// @botsteam-commerce/commerce-core — Wave 0067 (Builder A): B2B2C.
//
// A reseller channel sells to end consumers through a merchant
// order: the reseller takes an order from a consumer, the merchant
// fulfils it, and the money splits between merchant and reseller.
// The split is recorded in integer minor units and must sum to
// the merchant order total exactly — a split that does not add up
// is refused, never rounded into shape.
//
// Machines (0067 state_transitions):
//   b2b2c_channels: NULL -> active; active -> suspended/closed;
//     suspended -> active.
//   b2b2c_orders: NULL -> linked; linked -> fulfilled/disputed;
//     fulfilled/disputed -> settled.
//
// A channel's reseller must be an active mv_reseller. A linked
// order's reseller order must belong to the channel's reseller,
// and its merchant order must belong to the channel's store.
// Unknowns stay null with a named reason, never zero/guessed.

import { walkMachine } from "./ai-manager.mjs";

export const B2B2C_FULFILMENT_SPLITS = ["reseller", "merchant", "split"];
export const B2B2C_CHANNEL_STATUSES = ["active", "suspended", "closed"];
export const B2B2C_ORDER_STATUSES = ["linked", "fulfilled", "disputed", "settled"];

function b2b2cError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

async function getChannelRow(client, orgId, channelId) {
  if (!isUuid(channelId)) throw b2b2cError("b2b2c_channel_not_found", "no such B2B2C channel");
  const { rows: [row] } = await client.query(
    "SELECT * FROM b2b2c_channels WHERE id = $1 AND org_id = $2",
    [channelId, orgId],
  );
  if (!row) throw b2b2cError("b2b2c_channel_not_found", "no such B2B2C channel");
  return row;
}

async function getB2b2cOrderRow(client, orgId, orderId) {
  if (!isUuid(orderId)) throw b2b2cError("b2b2c_order_not_found", "no such B2B2C order");
  const { rows: [row] } = await client.query(
    "SELECT * FROM b2b2c_orders WHERE id = $1 AND org_id = $2",
    [orderId, orgId],
  );
  if (!row) throw b2b2cError("b2b2c_order_not_found", "no such B2B2C order");
  return row;
}

async function walkChannel(client, orgId, channelId, to) {
  const channel = await getChannelRow(client, orgId, channelId);
  if (channel.status === to) return channel;
  await walkMachine(client, "b2b2c_channels", "b2b2c_channels", channelId, to);
  return getChannelRow(client, orgId, channelId);
}

async function walkB2b2cOrder(client, orgId, orderId, to) {
  const order = await getB2b2cOrderRow(client, orgId, orderId);
  if (order.status === to) return order;
  await walkMachine(client, "b2b2c_orders", "b2b2c_orders", orderId, to);
  return getB2b2cOrderRow(client, orgId, orderId);
}

// --- Channels ---

export async function createChannel(client, orgId, { storeId, resellerId, commissionBps = 0, fulfilmentSplit = "merchant" }) {
  if (!isUuid(storeId)) throw b2b2cError("store_not_found", "no such store in this org");
  if (!isUuid(resellerId)) throw b2b2cError("b2b2c_reseller_not_found", "no such reseller in this org");
  if (!Number.isInteger(commissionBps) || commissionBps < 0 || commissionBps > 10000) {
    throw b2b2cError("invalid_commission_rate", "the commission rate must be between 0 and 10000 basis points");
  }
  if (!B2B2C_FULFILMENT_SPLITS.includes(fulfilmentSplit)) {
    throw b2b2cError("invalid_fulfilment_split", `the fulfilment split is reseller, merchant or split (got ${fulfilmentSplit})`);
  }
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw b2b2cError("store_not_found", "no such store in this org");
  const { rows: [reseller] } = await client.query(
    "SELECT id, status, store_id FROM mv_resellers WHERE id = $1 AND org_id = $2",
    [resellerId, orgId],
  );
  if (!reseller) throw b2b2cError("b2b2c_reseller_not_found", "no such reseller in this org");
  if (reseller.status !== "active") {
    throw b2b2cError("b2b2c_reseller_not_active", `only an active reseller can open a B2B2C channel (this one is ${reseller.status})`);
  }
  if (reseller.store_id !== storeId) {
    throw b2b2cError("b2b2c_reseller_store_mismatch", "the reseller belongs to a different store than the channel");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b2c_channels (org_id, store_id, reseller_id, commission_bps, fulfilment_split, status)
     VALUES ($1, $2, $3, $4, $5, 'active') RETURNING *`,
    [orgId, storeId, resellerId, commissionBps, fulfilmentSplit],
  );
  return row;
}

export async function getChannel(client, orgId, channelId) {
  return getChannelRow(client, orgId, channelId);
}

export async function listChannels(client, orgId, { storeId = null, status = null, limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM b2b2c_channels WHERE org_id = $1
      AND ($2::uuid IS NULL OR store_id = $2)
      AND ($3::text IS NULL OR status = $3)
     ORDER BY created_at DESC LIMIT $4`,
    [orgId, storeId, status, limit],
  );
  return rows;
}

export const suspendChannel = (client, orgId, channelId) => walkChannel(client, orgId, channelId, "suspended");
export const closeChannel = (client, orgId, channelId) => walkChannel(client, orgId, channelId, "closed");
export const reactivateChannel = (client, orgId, channelId) => walkChannel(client, orgId, channelId, "active");

// --- Linked orders ---

export async function linkOrder(client, orgId, { channelId, resellerOrderId = null, merchantOrderId, consumerCustomerId = null, splitMerchantMinor, splitResellerMinor }) {
  const channel = await getChannelRow(client, orgId, channelId);
  if (channel.status !== "active") {
    throw b2b2cError("b2b2c_channel_not_active", `only an active channel can link orders (this one is ${channel.status})`);
  }
  if (!Number.isInteger(splitMerchantMinor) || splitMerchantMinor < 0) {
    throw b2b2cError("invalid_split", "the merchant split must be a non-negative integer in minor units");
  }
  if (!Number.isInteger(splitResellerMinor) || splitResellerMinor < 0) {
    throw b2b2cError("invalid_split", "the reseller split must be a non-negative integer in minor units");
  }
  if (!isUuid(merchantOrderId)) throw b2b2cError("b2b2c_merchant_order_not_found", "no such merchant order");
  if (resellerOrderId) {
    if (!isUuid(resellerOrderId)) throw b2b2cError("b2b2c_reseller_order_not_found", "no such reseller order in this org");
    const { rows: [resellerOrder] } = await client.query(
      "SELECT id, reseller_id, order_id FROM mv_reseller_orders WHERE id = $1 AND org_id = $2",
      [resellerOrderId, orgId],
    );
    if (!resellerOrder) throw b2b2cError("b2b2c_reseller_order_not_found", "no such reseller order in this org");
    if (resellerOrder.reseller_id !== channel.reseller_id) {
      throw b2b2cError("b2b2c_reseller_order_mismatch", "the reseller order belongs to a different reseller than the channel");
    }
    if (resellerOrder.order_id !== merchantOrderId) {
      throw b2b2cError("b2b2c_order_mismatch", "the reseller order points at a different merchant order than the one being linked");
    }
  }
  const { rows: [merchantOrder] } = await client.query(
    "SELECT id, store_id, total_minor FROM merchant_orders WHERE id = $1",
    [merchantOrderId],
  );
  if (!merchantOrder) throw b2b2cError("b2b2c_merchant_order_not_found", "no such merchant order");
  if (merchantOrder.store_id !== channel.store_id) {
    throw b2b2cError("b2b2c_merchant_order_store_mismatch", "the merchant order belongs to a different store than the channel");
  }
  const totalMinor = Number(merchantOrder.total_minor);
  if (splitMerchantMinor + splitResellerMinor !== totalMinor) {
    throw b2b2cError(
      "b2b2c_split_mismatch",
      `the split ${splitMerchantMinor} + ${splitResellerMinor} = ${splitMerchantMinor + splitResellerMinor} does not sum to the merchant order total ${totalMinor}`,
    );
  }
  if (consumerCustomerId) {
    if (!isUuid(consumerCustomerId)) throw b2b2cError("b2b2c_consumer_not_found", "no such end consumer in this org");
    const { rows: [consumer] } = await client.query(
      "SELECT id FROM customers WHERE id = $1 AND org_id = $2",
      [consumerCustomerId, orgId],
    );
    if (!consumer) throw b2b2cError("b2b2c_consumer_not_found", "no such end consumer in this org");
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO b2b2c_orders (org_id, store_id, channel_id, reseller_order_id, merchant_order_id,
       consumer_customer_id, split_merchant_minor, split_reseller_minor, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'linked') RETURNING *`,
    [orgId, channel.store_id, channelId, resellerOrderId, merchantOrderId, consumerCustomerId, splitMerchantMinor, splitResellerMinor],
  );
  return row;
}

export async function getB2b2cOrder(client, orgId, orderId) {
  return getB2b2cOrderRow(client, orgId, orderId);
}

export async function listB2b2cOrders(client, orgId, { storeId = null, channelId = null, status = null, limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM b2b2c_orders WHERE org_id = $1
      AND ($2::uuid IS NULL OR store_id = $2)
      AND ($3::uuid IS NULL OR channel_id = $3)
      AND ($4::text IS NULL OR status = $4)
     ORDER BY created_at DESC LIMIT $5`,
    [orgId, storeId, channelId, status, limit],
  );
  return rows;
}

export async function getChannelOrders(client, orgId, channelId, { limit = 20 } = {}) {
  await getChannelRow(client, orgId, channelId);
  const { rows } = await client.query(
    "SELECT * FROM b2b2c_orders WHERE org_id = $1 AND channel_id = $2 ORDER BY created_at DESC LIMIT $3",
    [orgId, channelId, limit],
  );
  return rows;
}

export const fulfillB2b2cOrder = (client, orgId, orderId) => walkB2b2cOrder(client, orgId, orderId, "fulfilled");
export const disputeB2b2cOrder = (client, orgId, orderId) => walkB2b2cOrder(client, orgId, orderId, "disputed");
export const settleB2b2cOrder = (client, orgId, orderId) => walkB2b2cOrder(client, orgId, orderId, "settled");

/** The commission due on a linked order, from the channel rate
 * applied to the reseller's split — never to the whole order
 * total. Unknown when the order is not settled: the split is
 * recorded, the commission is not owed yet. */
export async function getB2b2cCommission(client, orgId, orderId) {
  const order = await getB2b2cOrderRow(client, orgId, orderId);
  const { rows: [channel] } = await client.query(
    "SELECT commission_bps FROM b2b2c_channels WHERE id = $1",
    [order.channel_id],
  );
  if (order.status !== "settled") {
    return { commissionMinor: null, reason: `b2b2c_order_not_settled: the order is ${order.status}` };
  }
  return {
    commissionMinor: Math.floor((Number(order.split_reseller_minor) * Number(channel.commission_bps)) / 10000),
    reason: null,
  };
}
