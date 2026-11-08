// @botsteam-commerce/storefront — Wave 0067 (Builder B):
// Admin pages for curated boxes, live commerce, distributor /
// dealer partners, and PIM vertical templates (POD + home
// appliance + apparel).
//
// INTEGRATOR WIRING (admin.mjs — this file changes neither
// dispatch nor the nav itself; the integrator adds, inside a
// `// Wave 0067 (Builder B)` region):
//   import { boxesPage, boxCreateRoute, boxStatusRoute,
//     liveEventsPage, liveEventCreateRoute, liveEventStatusRoute,
//     livePinRoute, liveUnpinRoute, distributorsPage,
//     distributorTierCreateRoute, distributorCreateRoute,
//     distributorStatusRoute, verticalsPage, verticalSeedRoute,
//     verticalApplyRoute, podArtworkApproveRoute } from "./s67-b-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0063 CX routes):
//   //   /admin/boxes                      -> boxCreateRoute
//   //   /admin/boxes/:id/activate|archive -> boxStatusRoute
//   //   /admin/live/events                -> liveEventCreateRoute
//   //   /admin/live/events/:id/go-live|end|replay|cancel
//   //                                     -> liveEventStatusRoute
//   //   /admin/live/events/:id/pin        -> livePinRoute
//   //   /admin/live/events/:id/unpin      -> liveUnpinRoute
//   //   /admin/partners/distributors/tiers -> distributorTierCreateRoute
//   //   /admin/partners/distributors      -> distributorCreateRoute
//   //   /admin/partners/distributors/:id/approve|reject|suspend|reactivate|close
//   //                                     -> distributorStatusRoute
//   //   /admin/pim/verticals/seed        -> verticalSeedRoute
//   //   /admin/pim/verticals/apply       -> verticalApplyRoute
//   //   /admin/pim/verticals/pod-artwork/:productId/approve
//   //                                     -> podArtworkApproveRoute
//   // handleAdmin GET:
//   //   /admin/boxes /admin/live/events /admin/partners/distributors
//   //   /admin/pim/verticals
//   // + ADMIN_NAV entries for the four new pages.
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live
// in handleAdmin/server.mjs and run BEFORE dispatch, so these
// route functions assume they are called post-CSRF-check and
// only enforce the RBAC permission themselves.
//
// Permissions (added to RBAC_PERMISSIONS in Wave 0067):
// - curated boxes: boxes.manage
// - live commerce: live.manage
// - distributors: partner.distributor.manage
// - vertical templates: pim.manage
// Page functions take { memberId }: when the wiring passes one,
// the view permission is enforced; when it does not, the page
// renders (the BI GET pattern — the owner session gate already
// ran). A null memberId on a POST route fails closed (denied).
//
// Honesty rules, enforced here, not just in the engines:
// - live events are in-platform only: the page says provider
//   sync is BLOCKED_BY_PROVIDER (Meta reporting-only, no
//   TikTok / Instagram Shopping / YouTube connector) and the
//   create form offers no provider choice.
// - a distributor with no tier shows its commission as
//   "unknown — no tier assigned", never 0.
// - distributor bearer tokens cannot be issued (see
//   partner-portal.mjs): the page says sessions are verified
//   descriptors, never a stored token, and offers no token.
// - a box price is the merchant-set price, shown as set —
//   never presented as computed from its members.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getStores,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  createBox,
  activateBox,
  archiveBox,
  listBoxes,
  createEvent,
  goLive,
  endEvent,
  replayEvent,
  cancelEvent,
  pinProduct,
  unpinProduct,
  listEvents,
  listEventPins,
  createTier,
  listTiers,
  createAccount,
  approveAccount,
  rejectAccount,
  suspendAccount,
  reactivateAccount,
  closeAccount,
  listDistributors,
  seedVerticalTemplates,
  listVerticalTemplates,
  applyVerticalTemplate,
  validateProductAgainstTemplate,
  approveArtwork,
  getPodProductionInfo,
  VERTICAL_TEMPLATE_DEFINITIONS,
  listAttributeSets,
} from "@botsteam-commerce/commerce-core";

export const S67B_PERMISSIONS = {
  boxes: "boxes.manage",
  live: "live.manage",
  distributors: "partner.distributor.manage",
  verticals: "pim.manage",
};

function s67bLinks() {
  return `<p><a href="/admin/boxes">Curated Boxes</a> &middot; <a href="/admin/live/events">Live Events</a> &middot; <a href="/admin/partners/distributors">Distributors</a> &middot; <a href="/admin/pim/verticals">PIM Verticals</a> &middot; <a href="/live">Public live feed</a></p>`;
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

function storePicker(stores, storeId, action) {
  return `<form method="get" action="${action}"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>`;
}

// ---------------------------------------------------------------- curated boxes

/** GET /admin/boxes — boxes per store + create form. */
export async function boxesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67B_PERMISSIONS.boxes);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const boxes = storeId ? await listBoxes(client, orgId, storeId, {}) : [];
  const { rows: products } = storeId
    ? await client.query("SELECT id, name, slug FROM products WHERE store_id = $1 ORDER BY name LIMIT 100", [storeId])
    : { rows: [] };
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Curated Boxes</h1>
<p>A box is a bundle-as-product: a real product row with fixed member variants and a merchant-set box price — the price is set by the merchant, never computed from the members. An active box is purchasable through the normal cart; a subscribable active box can be subscribed to on its cadence.</p>
${s67bLinks()}
${storePicker(stores, storeId, "/admin/boxes")}
${storeId ? `
<h2>Boxes</h2>
${table(["Product", "Members", "Box price", "Subscribable", "Cadence", "Status", ""], boxes.map((b) => {
  const product = products.find((p) => p.id === b.productId);
  return [
    escapeHtml(product?.name ?? b.productId.slice(0, 8)),
    String(b.memberVariantIds.length),
    `${b.boxPriceMinor} minor units`,
    b.subscribable ? "yes" : "no",
    escapeHtml(b.cadence ?? "—"),
    escapeHtml(b.status),
    b.status === "draft"
      ? `<form method="post" action="/admin/boxes/${b.id}/activate" style="display:inline"><button type="submit">Activate</button></form> <form method="post" action="/admin/boxes/${b.id}/archive" style="display:inline"><button type="submit">Archive</button></form>`
      : b.status === "active"
        ? `<form method="post" action="/admin/boxes/${b.id}/archive" style="display:inline"><button type="submit">Archive</button></form>`
        : "",
  ];
}))}
<h3>Create a box</h3>
<form method="post" action="/admin/boxes"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Product <select name="product_id" required>${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label></p>
<p><label>Member variant IDs (comma-separated, must exist in this org) <input name="member_variant_ids" required></label></p>
<p><label>Box price (minor units) <input name="box_price_minor" type="number" min="0" required></label>
<label><input type="checkbox" name="subscribable" value="1"> Subscribable</label>
<label>Cadence <select name="cadence"><option value="">—</option><option value="weekly">weekly</option><option value="monthly">monthly</option><option value="quarterly">quarterly</option></select></label></p>
<p><button type="submit">Create box (draft)</button></p></form>
` : "<p>Pick a store to manage its curated boxes.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Curated Boxes", body }) };
}

/** POST /admin/boxes — create a box (draft). */
export async function boxCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.boxes);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const memberVariantIds = (form.get("member_variant_ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const boxPriceMinor = parseIntField(form, "box_price_minor", { min: 0 });
  const subscribable = form.get("subscribable") === "1";
  const cadence = parseOptionalText(form, "cadence");
  try {
    if (boxPriceMinor === null) throw new Error("box price must be a non-negative integer in minor units");
    const box = await createBox(client, orgId, {
      storeId,
      productId: (form.get("product_id") ?? "").trim(),
      memberVariantIds,
      boxPriceMinor,
      subscribable,
      cadence,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "curated_boxes", entityId: box.id, action: "s67b_box_created", details: { storeId, status: box.status }, traceId });
    return { status: 303, redirect: `/admin/boxes?store=${storeId}` };
  } catch (err) {
    return boxesPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/boxes/:id/activate|archive. */
export async function boxStatusRoute(client, orgId, { boxId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.boxes);
  if (denied) return denied;
  try {
    const box = action === "activate" ? await activateBox(client, orgId, boxId) : await archiveBox(client, orgId, boxId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "curated_boxes", entityId: box.id, action: `s67b_box_${action}d`, details: { status: box.status }, traceId });
    return { status: 303, redirect: `/admin/boxes?store=${box.storeId}` };
  } catch (err) {
    return boxesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- live commerce

/** GET /admin/live/events — events per store, pins, create form. */
export async function liveEventsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67B_PERMISSIONS.live);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const events = storeId ? await listEvents(client, orgId, storeId, {}) : [];
  const { rows: products } = storeId
    ? await client.query("SELECT id, name FROM products WHERE store_id = $1 ORDER BY name LIMIT 100", [storeId])
    : { rows: [] };
  const pinsByEvent = new Map();
  for (const event of events) pinsByEvent.set(event.id, await listEventPins(client, orgId, event.id));
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Live Events</h1>
<p>In-platform live commerce only. Provider sync is BLOCKED_BY_PROVIDER — Meta is reporting-only and there is no TikTok, Instagram Shopping or YouTube connector, so events never claim an external stream. A product can be pinned while an event is scheduled or live.</p>
${s67bLinks()}
${storePicker(stores, storeId, "/admin/live/events")}
${storeId ? `
<h2>Events</h2>
${table(["Title", "Scheduled", "Status", "Pins", ""], events.map((e) => [
  escapeHtml(e.title),
  escapeHtml(new Date(e.scheduledAt).toISOString().slice(0, 16).replace("T", " ")),
  escapeHtml(e.status),
  (pinsByEvent.get(e.id) ?? []).map((p) => escapeHtml(p.productName)).join(", ") || "—",
  `${e.status === "scheduled" ? `<form method="post" action="/admin/live/events/${e.id}/go-live" style="display:inline"><button type="submit">Go live</button></form> <form method="post" action="/admin/live/events/${e.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : ""}${e.status === "live" ? `<form method="post" action="/admin/live/events/${e.id}/end" style="display:inline"><button type="submit">End</button></form>` : ""}${e.status === "ended" ? `<form method="post" action="/admin/live/events/${e.id}/replay" style="display:inline"><button type="submit">Replay</button></form>` : ""}`,
]))}
<h3>Create an event</h3>
<form method="post" action="/admin/live/events"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Title <input name="title" required></label>
<label>Scheduled at <input type="datetime-local" name="scheduled_at" required></label></p>
<p>Provider: in-platform only (no external provider can be selected — provider sync is BLOCKED_BY_PROVIDER).</p>
<p><button type="submit">Create event (scheduled)</button></p></form>
<h3>Pin a product</h3>
<form method="post" action="/admin/live/events/pin"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Event <select name="event_id" required>${events.filter((e) => e.status === "scheduled" || e.status === "live").map((e) => `<option value="${e.id}">${escapeHtml(e.title)} (${escapeHtml(e.status)})</option>`).join("")}</select></label>
<label>Product <select name="product_id" required>${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label>
<label>Position <input name="position" type="number" min="0" value="0"></label>
<button type="submit">Pin product</button></p></form>
<h3>Unpin a product</h3>
<form method="post" action="/admin/live/events/unpin"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Event <select name="event_id" required>${events.map((e) => `<option value="${e.id}">${escapeHtml(e.title)} (${escapeHtml(e.status)})</option>`).join("")}</select></label>
<label>Product <select name="product_id" required>${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label>
<button type="submit">Unpin product</button></p></form>
` : "<p>Pick a store to manage its live events.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Live Events", body }) };
}

/** POST /admin/live/events — create an event (scheduled, provider none). */
export async function liveEventCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.live);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const event = await createEvent(client, orgId, {
      storeId,
      title: (form.get("title") ?? "").trim(),
      scheduledAt: (form.get("scheduled_at") ?? "").trim(),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "live_events", entityId: event.id, action: "s67b_live_event_created", details: { storeId, status: event.status }, traceId });
    return { status: 303, redirect: `/admin/live/events?store=${storeId}` };
  } catch (err) {
    return liveEventsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/live/events/:id/go-live|end|replay|cancel. */
export async function liveEventStatusRoute(client, orgId, { eventId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.live);
  if (denied) return denied;
  try {
    const event =
      action === "go-live" ? await goLive(client, orgId, eventId)
      : action === "end" ? await endEvent(client, orgId, eventId)
      : action === "replay" ? await replayEvent(client, orgId, eventId)
      : await cancelEvent(client, orgId, eventId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "live_events", entityId: event.id, action: `s67b_live_event_${action}`, details: { status: event.status }, traceId });
    return { status: 303, redirect: `/admin/live/events?store=${event.storeId}` };
  } catch (err) {
    return liveEventsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/live/events/pin — pin a product to an event. */
export async function livePinRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.live);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const pin = await pinProduct(client, orgId, (form.get("event_id") ?? "").trim(), (form.get("product_id") ?? "").trim(), {
      position: parseIntField(form, "position", { min: 0 }) ?? 0,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "live_event_pins", entityId: pin.id, action: "s67b_live_product_pinned", details: { event_id: pin.eventId }, traceId });
    return { status: 303, redirect: `/admin/live/events?store=${storeId}` };
  } catch (err) {
    return liveEventsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/live/events/unpin — remove a product pin. */
export async function liveUnpinRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.live);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    await unpinProduct(client, orgId, (form.get("event_id") ?? "").trim(), (form.get("product_id") ?? "").trim());
    await writeAdminAudit(client, { orgId, memberId, entityType: "live_event_pins", entityId: (form.get("event_id") ?? "").trim(), action: "s67b_live_product_unpinned", details: {}, traceId });
    return { status: 303, redirect: `/admin/live/events?store=${storeId}` };
  } catch (err) {
    return liveEventsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- distributors

/** GET /admin/partners/distributors — tiers + accounts. */
export async function distributorsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67B_PERMISSIONS.distributors);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const tiers = storeId ? await listTiers(client, orgId, storeId) : [];
  const accounts = storeId ? await listDistributors(client, orgId, { storeId }) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Distributors &amp; Dealers</h1>
<p>Tiered B2B partners. A tier sets the commission rate; an account with no tier has an unknown commission — never 0. Distributor sessions are verified scoped descriptors (account + kind + tier + commission) — no bearer token is issued or stored, because partner_sessions cannot hold distributor tokens without a migration change; suspending or closing the account ends its session immediately.</p>
${s67bLinks()}
${storePicker(stores, storeId, "/admin/partners/distributors")}
${storeId ? `
<h2>Tiers</h2>
${table(["Name", "Commission", "Min volume", "Perks"], tiers.map((t) => [
  escapeHtml(t.name),
  `${t.commissionBps} bps`,
  `${t.minVolumeMinor} minor units`,
  escapeHtml(Object.keys(t.perks ?? {}).join(", ") || "—"),
]))}
<h3>Create a tier</h3>
<form method="post" action="/admin/partners/distributors/tiers"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Name <input name="name" required></label>
<label>Commission (bps) <input name="commission_bps" type="number" min="0" max="10000" value="0"></label>
<label>Min volume (minor units) <input name="min_volume_minor" type="number" min="0" value="0"></label>
<button type="submit">Create tier</button></p></form>
<h2>Accounts</h2>
${table(["Company", "Kind", "Email", "Tier", "Commission", "Status", ""], accounts.map((a) => [
  escapeHtml(a.companyName),
  escapeHtml(a.kind),
  escapeHtml(a.contactEmail),
  escapeHtml(a.tierName ?? "—"),
  a.commissionBps === null ? "unknown — no tier assigned" : `${a.commissionBps} bps`,
  escapeHtml(a.status),
  `${a.status === "pending" ? `<form method="post" action="/admin/partners/distributors/${a.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/partners/distributors/${a.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : ""}${a.status === "active" ? `<form method="post" action="/admin/partners/distributors/${a.id}/suspend" style="display:inline"><button type="submit">Suspend</button></form> <form method="post" action="/admin/partners/distributors/${a.id}/close" style="display:inline"><button type="submit">Close</button></form>` : ""}${a.status === "suspended" ? `<form method="post" action="/admin/partners/distributors/${a.id}/reactivate" style="display:inline"><button type="submit">Reactivate</button></form>` : ""}`,
]))}
<h3>Add an account</h3>
<form method="post" action="/admin/partners/distributors"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Company <input name="company_name" required></label>
<label>Contact email <input name="contact_email" type="email" required></label>
<label>Kind <select name="kind"><option value="distributor">distributor</option><option value="dealer">dealer</option></select></label>
<label>Tier <select name="tier_id"><option value="">— no tier —</option>${tiers.map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`).join("")}</select></label>
<button type="submit">Add account (pending)</button></p></form>
` : "<p>Pick a store to manage its distributors.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Distributors & Dealers", body }) };
}

/** POST /admin/partners/distributors/tiers — create a tier. */
export async function distributorTierCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.distributors);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const tier = await createTier(client, orgId, {
      storeId,
      name: (form.get("name") ?? "").trim(),
      commissionBps: parseIntField(form, "commission_bps", { min: 0 }) ?? 0,
      minVolumeMinor: parseIntField(form, "min_volume_minor", { min: 0 }) ?? 0,
      perks: {},
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "distributor_tiers", entityId: tier.id, action: "s67b_distributor_tier_created", details: { storeId }, traceId });
    return { status: 303, redirect: `/admin/partners/distributors?store=${storeId}` };
  } catch (err) {
    return distributorsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/partners/distributors — create an account (pending). */
export async function distributorCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.distributors);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const account = await createAccount(client, orgId, {
      storeId,
      tierId: parseOptionalText(form, "tier_id"),
      companyName: (form.get("company_name") ?? "").trim(),
      contactEmail: (form.get("contact_email") ?? "").trim(),
      kind: (form.get("kind") ?? "").trim(),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "distributor_accounts", entityId: account.id, action: "s67b_distributor_created", details: { storeId, kind: account.kind }, traceId });
    return { status: 303, redirect: `/admin/partners/distributors?store=${storeId}` };
  } catch (err) {
    const message = err.issues ? `Invalid distributor input: ${err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` : err.message;
    return distributorsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, message);
  }
}

/** POST /admin/partners/distributors/:id/approve|reject|suspend|reactivate|close. */
export async function distributorStatusRoute(client, orgId, { distributorId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.distributors);
  if (denied) return denied;
  try {
    const account =
      action === "approve" ? await approveAccount(client, orgId, distributorId)
      : action === "reject" ? await rejectAccount(client, orgId, distributorId)
      : action === "suspend" ? await suspendAccount(client, orgId, distributorId)
      : action === "reactivate" ? await reactivateAccount(client, orgId, distributorId)
      : await closeAccount(client, orgId, distributorId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "distributor_accounts", entityId: account.id, action: `s67b_distributor_${action}d`, details: { status: account.status }, traceId });
    return { status: 303, redirect: `/admin/partners/distributors?store=${account.storeId}` };
  } catch (err) {
    return distributorsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- PIM verticals

/** GET /admin/pim/verticals — seeded templates, applied sets, POD artwork queue. */
export async function verticalsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67B_PERMISSIONS.verticals);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const templates = await listVerticalTemplates(client, orgId);
  const seededVerticals = new Set(templates.map((t) => t.vertical));
  const applied = {};
  const validations = {};
  const podInfo = {};
  let podProducts = [];
  if (storeId) {
    const sets = await listAttributeSets(client, orgId, storeId);
    const setNames = new Set(sets.map((s) => s.name));
    for (const vertical of ["pod", "home_appliance", "apparel"]) {
      applied[vertical] = setNames.has(VERTICAL_TEMPLATE_DEFINITIONS[vertical].name);
    }
    const { rows: products } = await client.query(
      "SELECT id, name FROM products WHERE store_id = $1 ORDER BY name LIMIT 50",
      [storeId],
    );
    for (const product of products) {
      try {
        validations[product.id] = await validateProductAgainstTemplate(client, orgId, storeId, product.id, "pod");
      } catch {
        validations[product.id] = null;
      }
      try {
        podInfo[product.id] = await getPodProductionInfo(client, orgId, storeId, product.id);
      } catch {
        podInfo[product.id] = null;
      }
    }
    podProducts = products;
  }
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>PIM Vertical Templates</h1>
<p>Seeded attribute-set templates per vertical — POD, home appliance, apparel. Applying a template creates the real PIM attribute set (typed attributes, validated by the PIM engine) and activates it. POD production lead time (7 days) and the cancellation rule (cancellable until artwork is approved) come from the POD template definition and are shown on the product page for POD products.</p>
${s67bLinks()}
${templates.length === 0 ? `<form method="post" action="/admin/pim/verticals/seed"><button type="submit">Seed the three vertical templates</button></form>` : `<p>Seeded templates: ${escapeHtml([...seededVerticals].sort().join(", "))}.</p>`}
${storePicker(stores, storeId, "/admin/pim/verticals")}
${storeId ? `
<h2>Templates for this store</h2>
${table(["Vertical", "Attributes", "Lead time", "Cancellation", "Applied", ""], ["pod", "home_appliance", "apparel"].map((vertical) => {
  const template = templates.find((t) => t.vertical === vertical);
  const definition = template?.setDefinition ?? {};
  const attrs = (definition.attributes ?? []).map((a) => `${a.key} (${a.valueType}${a.required ? ", required" : ""})`).join(", ");
  return [
    escapeHtml(vertical),
    escapeHtml(attrs || "— not seeded —"),
    definition.productionLeadTimeDays === null || definition.productionLeadTimeDays === undefined
      ? escapeHtml(definition.productionLeadTimeReason ?? "—")
      : `${definition.productionLeadTimeDays} days`,
    escapeHtml(definition.cancellation?.note ?? "—"),
    applied[vertical] ? "yes" : "no",
    seededVerticals.has(vertical)
      ? `<form method="post" action="/admin/pim/verticals/apply"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><input type="hidden" name="vertical" value="${escapeHtml(vertical)}"><button type="submit">${applied[vertical] ? "Re-apply (no-op)" : "Apply template"}</button></form>`
      : "",
  ];
}))}
<h2>POD products — artwork + production</h2>
${table(["Product", "POD valid", "Artwork", "Lead time", "Cancellation", ""], (podProducts ?? []).map((p) => {
  const validation = validations[p.id];
  const info = podInfo[p.id];
  return [
    escapeHtml(p.name),
    validation ? (validation.valid ? "valid" : `missing: ${validation.missing.join(", ") || "—"}`) : "—",
    info ? (info.artworkApproved ? "approved" : info.artworkApplied ? "applied" : "not approved") : "—",
    info ? (info.productionLeadTimeDays === null ? escapeHtml(info.productionLeadTimeReason ?? "—") : `${info.productionLeadTimeDays} days`) : "—",
    escapeHtml(info?.cancellation?.cancellableUntil ?? "—"),
    `<form method="post" action="/admin/pim/verticals/pod-artwork/${p.id}/approve" style="display:inline"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><button type="submit">Approve artwork</button></form>`,
  ];
}))}
` : "<p>Pick a store to apply templates and review POD products.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "PIM Vertical Templates", body }) };
}

/** POST /admin/pim/verticals/seed — seed the three templates. */
export async function verticalSeedRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.verticals);
  if (denied) return denied;
  try {
    const seeded = await seedVerticalTemplates(client, orgId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_vertical_templates", entityId: seeded[0]?.id ?? orgId, action: "s67b_vertical_templates_seeded", details: { verticals: seeded.map((t) => t.vertical) }, traceId });
    return { status: 303, redirect: "/admin/pim/verticals" };
  } catch (err) {
    return verticalsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/pim/verticals/apply — apply one template to a store. */
export async function verticalApplyRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.verticals);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  const vertical = (form.get("vertical") ?? "").trim();
  try {
    const result = await applyVerticalTemplate(client, orgId, storeId, vertical);
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_attribute_sets", entityId: result.set.id, action: "s67b_vertical_template_applied", details: { storeId, vertical, already_applied: result.alreadyApplied }, traceId });
    return { status: 303, redirect: `/admin/pim/verticals?store=${storeId}` };
  } catch (err) {
    return verticalsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/pim/verticals/pod-artwork/:productId/approve — approve draft POD artwork. */
export async function podArtworkApproveRoute(client, orgId, { productId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67B_PERMISSIONS.verticals);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const approved = await approveArtwork(client, orgId, { storeId, productId, reviewedBy: memberId ?? "owner" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_enrichments", entityId: approved[0]?.id ?? productId, action: "s67b_pod_artwork_approved", details: { storeId, product_id: productId, approved: approved.length }, traceId });
    return { status: 303, redirect: `/admin/pim/verticals?store=${storeId}` };
  } catch (err) {
    return verticalsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}
