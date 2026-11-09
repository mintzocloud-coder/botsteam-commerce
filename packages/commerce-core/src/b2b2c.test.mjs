// @botsteam-commerce/commerce-core — Wave 0067 (Builder A): B2B2C tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createReseller, approveReseller, setResellerPrice, createResellerOrder,
} from "./mv.mjs";
import {
  createChannel, getChannel, listChannels, suspendChannel, closeChannel,
  reactivateChannel, linkOrder, getB2b2cOrder, listB2b2cOrders,
  getChannelOrders, fulfillB2b2cOrder, disputeB2b2cOrder, settleB2b2cOrder,
  getB2b2cCommission,
} from "./b2b2c.mjs";

async function seedStore(orgId, slug) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const variants = {};
    for (const [key, price, cost, sku] of [["a", 1999, 1000, "TEST-TEE-001-S"], ["b", 999, 400, "TEST-MUG-001-ONE"]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-${key}`, `${slug} ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier ${key}`]);
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, sku, `${slug} Supply ${key}`]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, $3, 'USD', true)", [variant.id, sp.id, cost]);
      await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 100, 0)", [orgId, variant.id, supplier.id]);
      variants[key] = { product, variant, supplier, sp };
    }
    return { store, brand, variants };
  });
}

async function seedResellerOrder(orgId, store, variant, { price = 1400, moq = 1, quantity = 2, email = "reseller@example.test" } = {}) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    const reseller = await createReseller(c, orgId, { storeId: store.id, name: "Reseller One", email });
    await approveReseller(c, orgId, reseller.id);
    await setResellerPrice(c, orgId, { resellerId: reseller.id, variantId: variant.id, priceMinor: price, moq });
    const order = await createResellerOrder(c, orgId, { resellerId: reseller.id, storeId: store.id, lines: [{ variantId: variant.id, quantity }] });
    const { rows: [linked] } = await c.query("SELECT id FROM mv_reseller_orders WHERE order_id = $1", [order.orderId]);
    const { rows: [consumer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `consumer-${randomUUID()}@example.test`, "End Consumer"],
    );
    return { reseller, order, resellerOrderId: linked.id, consumer };
  });
}

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

test("b2b2c drift: state total 841, 4 channel + 5 order machine rows, RLS forced", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "672 + 63 (0067) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
    const { rows: [channels] } = await c.query("SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'b2b2c_channels'");
    assert.equal(channels.n, 4);
    const { rows: [orders] } = await c.query("SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'b2b2c_orders'");
    assert.equal(orders.n, 5);
    const { rows: [forced] } = await c.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('b2b2c_channels', 'b2b2c_orders') AND relforcerowsecurity = true",
    );
    assert.equal(forced.n, 2, "both B2B2C tables are RLS FORCED");
  });
});

test("b2b2c channels: create needs an active reseller, suspend/reactivate/close walk the machine", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "b2b2c-chan");
  const a = variants.a.variant;
  await asOrg(setupCtx.app, orgId, async (c) => {
    const pending = await createReseller(c, orgId, { storeId: store.id, name: "Pending Reseller", email: "pending@example.test" });
    await assert.rejects(
      createChannel(c, orgId, { storeId: store.id, resellerId: pending.id, commissionBps: 500, fulfilmentSplit: "split" }),
      (err) => err.code === "b2b2c_reseller_not_active",
      "a pending reseller cannot open a channel",
    );
    await assert.rejects(
      createChannel(c, orgId, { storeId: store.id, resellerId: pending.id, commissionBps: 10001 }),
      (err) => err.code === "invalid_commission_rate",
    );
    await assert.rejects(
      createChannel(c, orgId, { storeId: store.id, resellerId: pending.id, commissionBps: 100, fulfilmentSplit: "pigeon" }),
      (err) => err.code === "invalid_fulfilment_split",
    );
    const reseller = await createReseller(c, orgId, { storeId: store.id, name: "Reseller One", email: "reseller@example.test" });
    await approveReseller(c, orgId, reseller.id);
    const channel = await createChannel(c, orgId, { storeId: store.id, resellerId: reseller.id, commissionBps: 1000, fulfilmentSplit: "split" });
    assert.equal(channel.status, "active");
    assert.equal(channel.commission_bps, 1000);
    const suspended = await suspendChannel(c, orgId, channel.id);
    assert.equal(suspended.status, "suspended");
    await assert.rejects(
      closeChannel(c, orgId, channel.id),
      (err) => err.code === "invalid_transition",
      "suspended -> closed is not an edge",
    );
    const reactivated = await reactivateChannel(c, orgId, channel.id);
    assert.equal(reactivated.status, "active");
    const again = await reactivateChannel(c, orgId, channel.id);
    assert.equal(again.status, "active", "reactivating an active channel is a no-op");
    const closed = await closeChannel(c, orgId, channel.id);
    assert.equal(closed.status, "closed");
    await assert.rejects(
      reactivateChannel(c, orgId, channel.id),
      (err) => err.code === "invalid_transition",
      "closed -> active is not an edge",
    );
    const listed = await listChannels(c, orgId, { storeId: store.id, status: "closed" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, channel.id);
    await assert.rejects(getChannel(c, orgId, randomUUID()), (err) => err.code === "b2b2c_channel_not_found");
    void a;
  });
});

test("b2b2c linkOrder: the split must sum to the merchant order total, and the reseller order must match", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "b2b2c-link");
  const a = variants.a.variant;
  const { reseller, order, resellerOrderId, consumer } = await seedResellerOrder(orgId, store, a, { price: 1400, quantity: 2 });
  assert.equal(order.totalMinor, 2800, "2 x the reseller price 1400");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const channel = await createChannel(c, orgId, { storeId: store.id, resellerId: reseller.id, commissionBps: 1000, fulfilmentSplit: "split" });
    await assert.rejects(
      linkOrder(c, orgId, { channelId: channel.id, resellerOrderId, merchantOrderId: order.orderId, consumerCustomerId: consumer.id, splitMerchantMinor: 2000, splitResellerMinor: 700 }),
      (err) => err.code === "b2b2c_split_mismatch",
      "2700 != 2800",
    );
    const linked = await linkOrder(c, orgId, { channelId: channel.id, resellerOrderId, merchantOrderId: order.orderId, consumerCustomerId: consumer.id, splitMerchantMinor: 2000, splitResellerMinor: 800 });
    assert.equal(linked.status, "linked");
    assert.equal(linked.split_merchant_minor, 2000);
    assert.equal(linked.split_reseller_minor, 800);
    assert.equal(linked.consumer_customer_id, consumer.id);
    const unknown = await getB2b2cCommission(c, orgId, linked.id);
    assert.equal(unknown.commissionMinor, null, "not settled yet — no commission owed");
    assert.match(unknown.reason, /not_settled/);
    const fulfilled = await fulfillB2b2cOrder(c, orgId, linked.id);
    assert.equal(fulfilled.status, "fulfilled");
    const settled = await settleB2b2cOrder(c, orgId, linked.id);
    assert.equal(settled.status, "settled");
    const commission = await getB2b2cCommission(c, orgId, linked.id);
    assert.equal(commission.commissionMinor, 80, "10% of the reseller's 800 split");
    const byChannel = await getChannelOrders(c, orgId, channel.id);
    assert.equal(byChannel.length, 1);
    const all = await listB2b2cOrders(c, orgId, { channelId: channel.id, status: "settled" });
    assert.equal(all.length, 1);
  });
});

test("b2b2c linkOrder: disputed path, wrong reseller order, suspended channel", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "b2b2c-dispute");
  const a = variants.a.variant;
  const first = await seedResellerOrder(orgId, store, a, { price: 1400, quantity: 1, email: "reseller-a@example.test" });
  const second = await seedResellerOrder(orgId, store, a, { price: 1400, quantity: 1, email: "reseller-b@example.test" });
  await asOrg(setupCtx.app, orgId, async (c) => {
    const channel = await createChannel(c, orgId, { storeId: store.id, resellerId: first.reseller.id, commissionBps: 500 });
    await assert.rejects(
      linkOrder(c, orgId, { channelId: channel.id, resellerOrderId: second.resellerOrderId, merchantOrderId: second.order.orderId, splitMerchantMinor: 700, splitResellerMinor: 700 }),
      (err) => err.code === "b2b2c_reseller_order_mismatch",
      "the second reseller's order cannot ride the first reseller's channel",
    );
    const linked = await linkOrder(c, orgId, { channelId: channel.id, resellerOrderId: first.resellerOrderId, merchantOrderId: first.order.orderId, splitMerchantMinor: 1400, splitResellerMinor: 0 });
    assert.equal(linked.split_reseller_minor, 0, "a zero reseller split is valid when the sum matches");
    const disputed = await disputeB2b2cOrder(c, orgId, linked.id);
    assert.equal(disputed.status, "disputed");
    await assert.rejects(
      fulfillB2b2cOrder(c, orgId, linked.id),
      (err) => err.code === "invalid_transition",
      "disputed -> fulfilled is not an edge",
    );
    const settled = await settleB2b2cOrder(c, orgId, linked.id);
    assert.equal(settled.status, "settled");
    await suspendChannel(c, orgId, channel.id);
    await assert.rejects(
      linkOrder(c, orgId, { channelId: channel.id, merchantOrderId: first.order.orderId, splitMerchantMinor: 1400, splitResellerMinor: 0 }),
      (err) => err.code === "b2b2c_channel_not_active",
      "a suspended channel links nothing",
    );
  });
});

test("b2b2c RLS: org B sees nothing of org A, and an unset org sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store, variants } = await seedStore(orgA, "b2b2c-rls");
  const a = variants.a.variant;
  const { reseller, order } = await seedResellerOrder(orgA, store, a, { price: 1400, quantity: 1 });
  let channelId;
  let linkedId;
  await asOrg(setupCtx.app, orgA, async (c) => {
    const channel = await createChannel(c, orgA, { storeId: store.id, resellerId: reseller.id, commissionBps: 100 });
    channelId = channel.id;
    const linked = await linkOrder(c, orgA, { channelId: channel.id, resellerOrderId: null, merchantOrderId: order.orderId, splitMerchantMinor: 1400, splitResellerMinor: 0 });
    linkedId = linked.id;
  });
  await asOrg(setupCtx.app, orgB, async (c) => {
    assert.deepEqual(await listChannels(c, orgB, {}), []);
    assert.deepEqual(await listB2b2cOrders(c, orgB, {}), []);
    await assert.rejects(getChannel(c, orgB, channelId), (err) => err.code === "b2b2c_channel_not_found");
    await assert.rejects(getB2b2cOrder(c, orgB, linkedId), (err) => err.code === "b2b2c_order_not_found");
  });
  await asOrg(setupCtx.app, null, async (c) => {
    assert.deepEqual(await listChannels(c, orgA, {}), [], "unset org sees nothing");
    assert.deepEqual(await listB2b2cOrders(c, orgA, {}), []);
  });
});
