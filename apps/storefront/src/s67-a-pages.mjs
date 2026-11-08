// @botsteam-commerce/storefront — Wave 0067 (Builder A): B2B2C +
// preorder/backorder + digital admin pages.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { b2b2cChannelsPage, b2b2cChannelCreateRoute,
//     b2b2cChannelStatusRoute, b2b2cOrdersPage, b2b2cOrderStatusRoute,
//     preordersPage, preorderAvailabilityRoute, preorderCaptureRoute,
//     preorderCancelRoute, preorderExpireRoute, digitalDeliveriesPage,
//     digitalMarkRoute, digitalRevokeRoute } from "./s67-a-pages.mjs";
//   // handleAdmin GET:
//   //   /admin/b2b2c/channels /admin/b2b2c/orders
//   //   /admin/preorders /admin/digital/deliveries
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0062/0063 CX routes):
//   //   /admin/b2b2c/channels                  -> b2b2cChannelCreateRoute
//   //   /admin/b2b2c/channels/:id/suspend|close|reactivate
//   //   /admin/b2b2c/orders/:id/fulfil|dispute|settle
//   //   /admin/preorders/availability          -> preorderAvailabilityRoute
//   //   /admin/preorders/:id/capture|cancel    -> preorderCaptureRoute / preorderCancelRoute
//   //   /admin/preorders/expire                -> preorderExpireRoute
//   //   /admin/digital/products/:id/mark-digital -> digitalMarkRoute
//   //   /admin/digital/deliveries/:id/revoke   -> digitalRevokeRoute
//   // + ADMIN_NAV entries for the four new pages (in admin.mjs,
//   // Wave 0067 (Builder A) region).
//
// Conventions copied from cx-experience-pages.mjs: helpers
// (renderAdminPage / table / getStores / getOrgName /
// writeAdminAudit / denyWithoutPermission) are imported from
// ./admin.mjs — no local copies. The session + CSRF gates live in
// handleAdmin/server.mjs and run BEFORE dispatch, so — exactly
// like the 0062/0063 routes — these route functions assume they
// are called post-CSRF-check and only enforce the RBAC permission
// themselves. A null memberId on a POST route fails closed.
//
// Permissions (RBAC_PERMISSIONS):
// - B2B2C channels + orders: b2b2c.manage
// - preorders: preorder.manage
// - digital deliveries: digital.manage
//
// Honesty rules, enforced here, not just in the engines:
// - digital license keys / download tokens are NEVER rendered:
//   admin lists show digests' presence (delivered_at / status)
//   only — the raw values were shown once, at issue, to the buyer.
// - preorder capture moves real (test-provider) money: the page
//   says the capture runs against the test PSP, never a live one.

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
import {
  createChannel, listChannels, suspendChannel, closeChannel,
  reactivateChannel, listB2b2cOrders, fulfillB2b2cOrder,
  disputeB2b2cOrder, settleB2b2cOrder,
  setVariantAvailability, listReservations, captureOnShipment,
  cancelReservation, expireReservations,
  markProductDigital, listDigitalDeliveries, revokeDelivery,
} from "@botsteam-commerce/commerce-core";

export const S67_A_PERMISSIONS = {
  b2b2c: "b2b2c.manage",
  preorder: "preorder.manage",
  digital: "digital.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function s67Links() {
  return `<p><a href="/admin/b2b2c/channels">B2B2C Channels</a> &middot; <a href="/admin/b2b2c/orders">B2B2C Orders</a> &middot; <a href="/admin/preorders">Pre-orders</a> &middot; <a href="/admin/digital/deliveries">Digital Deliveries</a></p>`;
}

function storePicker(stores, storeId, action) {
  return `<form method="get" action="${action}"><label>Store <select name="store"><option value="">— pick a store —</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Show</button></form>`;
}

function statusButtons(base, id, actions) {
  return actions
    .map(([action, label]) => `<form method="post" action="${base}/${id}/${action}" style="display:inline"><button type="submit">${label}</button></form>`)
    .join(" ");
}

// ---------------------------------------------------------------- B2B2C channels

/** GET /admin/b2b2c/channels — channels for one store + create form. */
export async function b2b2cChannelsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_A_PERMISSIONS.b2b2c);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const channels = storeId ? await listChannels(client, orgId, { storeId, limit: 100 }) : [];
  const { rows: resellers } = storeId
    ? await client.query(
        "SELECT id, name, email FROM mv_resellers WHERE org_id = $1 AND store_id = $2 AND status = 'active' ORDER BY name",
        [orgId, storeId],
      )
    : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>B2B2C Channels</h1>
<p>A reseller channel sells to end consumers through a merchant order; the money splits between merchant and reseller. A channel needs an active reseller.</p>
${s67Links()}
${storePicker(stores, storeId, "/admin/b2b2c/channels")}
${storeId ? `
<h2>Channels</h2>
${table(
  ["Reseller", "Commission", "Fulfilment", "Status", "Actions"],
  channels.map((ch) => [
    escapeHtml(ch.reseller_id),
    `${ch.commission_bps} bps`,
    escapeHtml(ch.fulfilment_split),
    escapeHtml(ch.status),
    ch.status === "active"
      ? statusButtons("/admin/b2b2c/channels", ch.id, [["suspend", "Suspend"], ["close", "Close"]])
      : ch.status === "suspended"
        ? statusButtons("/admin/b2b2c/channels", ch.id, [["reactivate", "Reactivate"]])
        : "",
  ]),
)}
<h2>Create channel</h2>
<form method="post" action="/admin/b2b2c/channels"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}">
<p><label>Reseller <select name="reseller_id">${resellers.map((r) => `<option value="${r.id}">${escapeHtml(r.name)} (${escapeHtml(r.email)})</option>`).join("")}</select></label>
<label>Commission (bps) <input name="commission_bps" type="number" min="0" max="10000" value="0"></label>
<label>Fulfilment <select name="fulfilment_split"><option value="merchant">merchant</option><option value="reseller">reseller</option><option value="split">split</option></select></label></p>
<p><button type="submit">Create channel</button></p></form>` : `<p>Pick a store to see its channels.</p>`}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "B2B2C Channels", body }) };
}

/** POST /admin/b2b2c/channels — create a channel. */
export async function b2b2cChannelCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.b2b2c);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const channel = await createChannel(client, orgId, {
      storeId,
      resellerId: (form.get("reseller_id") ?? "").trim(),
      commissionBps: Number(form.get("commission_bps") ?? 0),
      fulfilmentSplit: (form.get("fulfilment_split") ?? "merchant").trim(),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b2c_channels", entityId: channel.id, action: "s67_b2b2c_channel_created", details: { storeId, status: channel.status }, traceId });
    return { status: 303, redirect: `/admin/b2b2c/channels?store=${storeId}` };
  } catch (err) {
    return b2b2cChannelsPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

/** POST /admin/b2b2c/channels/:id/suspend|close|reactivate. */
export async function b2b2cChannelStatusRoute(client, orgId, { channelId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.b2b2c);
  if (denied) return denied;
  try {
    const channel =
      action === "suspend" ? await suspendChannel(client, orgId, channelId)
      : action === "close" ? await closeChannel(client, orgId, channelId)
      : await reactivateChannel(client, orgId, channelId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b2c_channels", entityId: channel.id, action: `s67_b2b2c_channel_${action}d`, details: { status: channel.status }, traceId });
    return { status: 303, redirect: `/admin/b2b2c/channels?store=${channel.store_id}` };
  } catch (err) {
    return b2b2cChannelsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- B2B2C orders

/** GET /admin/b2b2c/orders — linked end-consumer orders. */
export async function b2b2cOrdersPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_A_PERMISSIONS.b2b2c);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const status = url.searchParams.get("status") || "";
  const orders = storeId
    ? await listB2b2cOrders(client, orgId, { storeId, status: status || null, limit: 100 })
    : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>B2B2C Orders</h1>
<p>End-consumer orders linked through a reseller channel. The split is shown in minor units and always sums to the merchant order total.</p>
${s67Links()}
${storePicker(stores, storeId, "/admin/b2b2c/orders")}
${storeId ? `
<h2>Linked orders</h2>
${table(
  ["Channel", "Merchant order", "Merchant split", "Reseller split", "Status", "Actions"],
  orders.map((o) => [
    escapeHtml(o.channel_id),
    escapeHtml(o.merchant_order_id),
    escapeHtml(formatPrice(o.split_merchant_minor, "USD")),
    escapeHtml(formatPrice(o.split_reseller_minor, "USD")),
    escapeHtml(o.status),
    o.status === "linked"
      ? statusButtons("/admin/b2b2c/orders", o.id, [["fulfil", "Fulfil"], ["dispute", "Dispute"]])
      : ["fulfilled", "disputed"].includes(o.status)
        ? statusButtons("/admin/b2b2c/orders", o.id, [["settle", "Settle"]])
        : "",
  ]),
)}` : `<p>Pick a store to see its linked orders.</p>`}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "B2B2C Orders", body }) };
}

/** POST /admin/b2b2c/orders/:id/fulfil|dispute|settle. */
export async function b2b2cOrderStatusRoute(client, orgId, { orderId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.b2b2c);
  if (denied) return denied;
  try {
    const order =
      action === "fulfil" ? await fulfillB2b2cOrder(client, orgId, orderId)
      : action === "dispute" ? await disputeB2b2cOrder(client, orgId, orderId)
      : await settleB2b2cOrder(client, orgId, orderId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b2c_orders", entityId: order.id, action: `s67_b2b2c_order_${action}led`, details: { status: order.status }, traceId });
    return { status: 303, redirect: `/admin/b2b2c/orders?store=${order.store_id}` };
  } catch (err) {
    return b2b2cOrdersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- Pre-orders

/** GET /admin/preorders — reservations + availability form. */
export async function preordersPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_A_PERMISSIONS.preorder);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const status = url.searchParams.get("status") || "";
  const reservations = storeId
    ? await listReservations(client, orgId, { storeId, status: status || null, limit: 100 })
    : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Pre-orders</h1>
<p>Pre-order and back-order reservations. <strong>charge_on_ship</strong> holds the card at reservation time and captures when the goods ship; <strong>authorize_now</strong> charges immediately. Captures run against the test PSP, never a live one.</p>
${s67Links()}
${storePicker(stores, storeId, "/admin/preorders")}
${storeId ? `
<h2>Reservations</h2>
${table(
  ["Variant", "Qty", "Amount", "Charge timing", "Available from", "Status", "Actions"],
  reservations.map((r) => [
    escapeHtml(r.variant_id),
    String(r.quantity),
    escapeHtml(formatPrice(r.amount_minor, r.currency)),
    escapeHtml(r.charge_timing),
    r.available_from ? escapeHtml(new Date(r.available_from).toISOString().slice(0, 10)) : "—",
    escapeHtml(r.status),
    r.status === "reserved"
      ? statusButtons("/admin/preorders", r.id, [["capture", "Capture on shipment"], ["cancel", "Cancel"]])
      : "",
  ]),
)}
<h2>Set variant availability</h2>
<form method="post" action="/admin/preorders/availability">
<p><label>Variant ID <input name="variant_id" size="36"></label>
<label>Availability <select name="availability_kind"><option value="preorder">preorder</option><option value="backorder">backorder</option><option value="in_stock">in_stock</option></select></label>
<label>Available from <input name="available_from" type="date"></label></p>
<p><button type="submit">Set availability</button></p></form>
<form method="post" action="/admin/preorders/expire"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><p><button type="submit">Expire stale reservations</button> (reserved holds whose availability date passed 30+ days ago)</p></form>` : `<p>Pick a store to see its reservations.</p>`}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Pre-orders", body }) };
}

/** POST /admin/preorders/availability — set a variant's availability kind + date. */
export async function preorderAvailabilityRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.preorder);
  if (denied) return denied;
  const variantId = (form.get("variant_id") ?? "").trim();
  try {
    const variant = await setVariantAvailability(client, orgId, variantId, {
      availabilityKind: (form.get("availability_kind") ?? "preorder").trim(),
      availableFrom: (form.get("available_from") || "").trim() || null,
    });
    const { rows: [product] } = await client.query("SELECT store_id FROM products WHERE id = $1", [variant.product_id]);
    await writeAdminAudit(client, { orgId, memberId, entityType: "product_variants", entityId: variant.id, action: "s67_preorder_availability_set", details: { availabilityKind: variant.availability_kind, availableFrom: variant.available_from }, traceId });
    return { status: 303, redirect: `/admin/preorders?store=${product?.store_id ?? ""}` };
  } catch (err) {
    return preordersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/preorders/:id/capture — capture the held authorization on shipment. */
export async function preorderCaptureRoute(client, orgId, { reservationId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.preorder);
  if (denied) return denied;
  try {
    const reservation = await captureOnShipment(client, orgId, getTestProvider(), reservationId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "preorder_reservations", entityId: reservation.id, action: "s67_preorder_captured", details: { status: reservation.status, amountMinor: reservation.amount_minor }, traceId });
    return { status: 303, redirect: `/admin/preorders?store=${reservation.store_id}` };
  } catch (err) {
    return preordersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/preorders/:id/cancel — void the held authorization. */
export async function preorderCancelRoute(client, orgId, { reservationId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.preorder);
  if (denied) return denied;
  try {
    const reservation = await cancelReservation(client, orgId, getTestProvider(), reservationId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "preorder_reservations", entityId: reservation.id, action: "s67_preorder_cancelled", details: { status: reservation.status }, traceId });
    return { status: 303, redirect: `/admin/preorders?store=${reservation.store_id}` };
  } catch (err) {
    return preordersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/preorders/expire — expire stale held reservations. */
export async function preorderExpireRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.preorder);
  if (denied) return denied;
  const storeId = (form.get("store_id") ?? "").trim();
  try {
    const expired = await expireReservations(client, orgId, { provider: getTestProvider() });
    await writeAdminAudit(client, { orgId, memberId, entityType: "preorder_reservations", entityId: null, action: "s67_preorder_expired", details: { expiredCount: expired.length }, traceId });
    return { status: 303, redirect: `/admin/preorders?store=${storeId}` };
  } catch (err) {
    return preordersPage(client, orgId, { searchParams: new URLSearchParams({ store: storeId }) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- Digital deliveries

/** GET /admin/digital/deliveries — deliveries + mark-digital form. */
export async function digitalDeliveriesPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateView(client, orgId, memberId, S67_A_PERMISSIONS.digital);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const status = url.searchParams.get("status") || "";
  const deliveries = storeId
    ? await listDigitalDeliveries(client, orgId, { storeId, status: status || null, limit: 100 })
    : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Digital Deliveries</h1>
<p>License-key + download-link deliveries on paid orders. Raw keys and tokens are never shown here — they were shown once, to the buyer, at issue; only digests are stored.</p>
${s67Links()}
${storePicker(stores, storeId, "/admin/digital/deliveries")}
${storeId ? `
<h2>Deliveries</h2>
${table(
  ["Order", "Variant", "Delivered at", "Status", "Actions"],
  deliveries.map((d) => [
    escapeHtml(d.order_id),
    escapeHtml(d.variant_id),
    d.delivered_at ? escapeHtml(new Date(d.delivered_at).toISOString().slice(0, 10)) : "—",
    escapeHtml(d.status),
    d.status === "delivered"
      ? statusButtons("/admin/digital/deliveries", d.id, [["revoke", "Revoke"]])
      : "",
  ]),
)}
<h2>Mark a product digital</h2>
<form method="post" action="/admin/digital/products/mark-digital">
<p><label>Product ID <input name="product_id" size="36"></label></p>
<p><button type="submit">Mark digital</button> (refused while physical fulfilment is outstanding for the product)</p></form>` : `<p>Pick a store to see its deliveries.</p>`}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Digital Deliveries", body }) };
}

/** POST /admin/digital/products/mark-digital — mark a product digital. */
export async function digitalMarkRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.digital);
  if (denied) return denied;
  const productId = (form.get("product_id") ?? "").trim();
  try {
    const product = await markProductDigital(client, orgId, productId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "products", entityId: product.id, action: "s67_product_marked_digital", details: { productKind: product.product_kind }, traceId });
    return { status: 303, redirect: `/admin/digital/deliveries?store=${product.store_id}` };
  } catch (err) {
    return digitalDeliveriesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/digital/deliveries/:id/revoke. */
export async function digitalRevokeRoute(client, orgId, { deliveryId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, S67_A_PERMISSIONS.digital);
  if (denied) return denied;
  try {
    const delivery = await revokeDelivery(client, orgId, deliveryId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "digital_deliveries", entityId: delivery.id, action: "s67_digital_delivery_revoked", details: { status: delivery.status }, traceId });
    return { status: 303, redirect: `/admin/digital/deliveries?store=${delivery.store_id}` };
  } catch (err) {
    return digitalDeliveriesPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}
