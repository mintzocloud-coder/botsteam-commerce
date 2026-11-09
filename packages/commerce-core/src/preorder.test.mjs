// @botsteam-commerce/commerce-core — Wave 0067 (Builder A): preorder / backorder tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  setVariantAvailability, getVariantAvailability, createReservation,
  getReservation, listReservations, captureOnShipment, cancelReservation,
  fulfillReservation, refundReservation, expireReservations,
  sweepPreorderCaptures, renderAvailabilityDisclosure,
} from "./preorder.mjs";

const provider = createTestProvider({ webhookSecret: "preorder-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

async function seedStore(orgId, slug) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-tee`, `${slug} Tee`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-TEE`, 1999],
    );
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "buyer@example.test", "Test Buyer"],
    );
    return { store, brand, product, variant, customer };
  });
}

async function seedPreorderVariant(orgId, store, variant, availableFrom = "2026-11-20") {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    const updated = await setVariantAvailability(c, orgId, variant.id, { availabilityKind: "preorder", availableFrom });
    return updated;
  });
}

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

test("preorder drift: state total 841, 6 reservation machine rows, RLS forced", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "672 + 63 (0067) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
    const { rows: [rows] } = await c.query("SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'preorder_reservations'");
    assert.equal(rows.n, 6);
    const { rows: [forced] } = await c.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relname = 'preorder_reservations' AND relforcerowsecurity = true",
    );
    assert.equal(forced.n, 1);
  });
});

test("preorder availability: preorder/backorder need an available_from date", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant } = await seedStore(orgId, "pre-avail");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      setVariantAvailability(c, orgId, variant.id, { availabilityKind: "preorder" }),
      (err) => err.code === "preorder_available_from_required",
    );
    await assert.rejects(
      setVariantAvailability(c, orgId, variant.id, { availabilityKind: "backorder", availableFrom: "not-a-date" }),
      (err) => err.code === "invalid_available_from",
    );
    await assert.rejects(
      setVariantAvailability(c, orgId, variant.id, { availabilityKind: "someday", availableFrom: "2026-11-20" }),
      (err) => err.code === "invalid_availability_kind",
    );
    const updated = await setVariantAvailability(c, orgId, variant.id, { availabilityKind: "backorder", availableFrom: "2026-12-01" });
    assert.equal(updated.availability_kind, "backorder");
    assert.equal(updated.available_from.toISOString().slice(0, 10), "2026-12-01");
    const read = await getVariantAvailability(c, orgId, variant.id);
    assert.equal(read.availabilityKind, "backorder");
    assert.equal(read.availableFrom, "2026-12-01");
    assert.equal(read.priceMinor, 1999);
    void store;
  });
});

test("preorder authorize_now: authorized + captured at once, amount is price x quantity", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant, customer } = await seedStore(orgId, "pre-now");
  await seedPreorderVariant(orgId, store, variant, "2026-11-20");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const reservation = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 2, chargeTiming: "authorize_now", buyer: BUYER,
    });
    assert.equal(reservation.status, "charged");
    assert.equal(reservation.amount_minor, 3998, "2 x 1999, derived never supplied");
    assert.equal(reservation.currency, "USD");
    assert.equal(reservation.charge_timing, "authorize_now");
    assert.equal(reservation.available_from.toISOString().slice(0, 10), "2026-11-20");
    assert.ok(reservation.payment_intent_id, "the authorization intent is stored");
    assert.ok(reservation.orderId, "the backing order id rides back");
    const { rows: [intent] } = await c.query("SELECT status, amount_minor FROM payment_intents WHERE id = $1", [reservation.payment_intent_id]);
    assert.equal(intent.status, "captured");
    assert.equal(intent.amount_minor, 3998);
    const { rows: [order] } = await c.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [reservation.orderId]);
    assert.equal(order.status, "paid");
    assert.equal(order.total_minor, 3998);
    const fulfilled = await fulfillReservation(c, orgId, reservation.id);
    assert.equal(fulfilled.status, "fulfilled");
    await assert.rejects(
      cancelReservation(c, orgId, provider, reservation.id),
      (err) => err.code === "preorder_not_reserved",
      "a fulfilled reservation cannot be cancelled",
    );
  });
});

test("preorder charge_on_ship: hold now, capture on shipment, refund from charged", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant, customer } = await seedStore(orgId, "pre-ship");
  await seedPreorderVariant(orgId, store, variant, "2026-11-10");
  let reservationId;
  await asOrg(setupCtx.app, orgId, async (c) => {
    const reservation = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    reservationId = reservation.id;
    assert.equal(reservation.status, "reserved", "the hold sits, uncaptured");
    assert.equal(reservation.amount_minor, 1999);
    const { rows: [intent] } = await c.query("SELECT status FROM payment_intents WHERE id = $1", [reservation.payment_intent_id]);
    assert.equal(intent.status, "authorized");
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [reservation.orderId]);
    assert.equal(order.status, "placed", "authorized alone is not paid");
    const charged = await captureOnShipment(c, orgId, provider, reservation.id);
    assert.equal(charged.status, "charged");
    const { rows: [paid] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [reservation.orderId]);
    assert.equal(paid.status, "paid");
    const again = await captureOnShipment(c, orgId, provider, reservation.id);
    assert.equal(again.status, "charged", "capture is idempotent");
    const refunded = await refundReservation(c, orgId, provider, reservation.id, { reason: "customer changed mind" });
    assert.equal(refunded.status, "refunded");
    const { rows: [refund] } = await c.query("SELECT amount_minor, status FROM refunds WHERE order_id = $1", [reservation.orderId]);
    assert.equal(refund.amount_minor, 1999);
    assert.equal(refund.status, "succeeded");
  });
  await asOrg(setupCtx.app, orgId, async (c) => {
    const again = await refundReservation(c, orgId, provider, reservationId);
    assert.equal(again.status, "refunded", "refund is idempotent — the second call returns the refunded row");
    const { rows: [refunds] } = await c.query("SELECT count(*)::int AS n FROM refunds WHERE order_id = (SELECT order_id FROM payment_intents WHERE id = (SELECT payment_intent_id FROM preorder_reservations WHERE id = $1))", [reservationId]);
    assert.equal(refunds.n, 1, "no second refund row is written");
  });
});

test("preorder cancel voids the hold; an in-stock variant cannot be reserved", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant, customer } = await seedStore(orgId, "pre-cancel");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      createReservation(c, orgId, { provider, storeId: store.id, variantId: variant.id, customerId: customer.id, quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER }),
      (err) => err.code === "preorder_variant_not_preorder",
      "the variant is still in_stock",
    );
    await assert.rejects(
      createReservation(c, orgId, { provider, storeId: store.id, variantId: variant.id, quantity: 0, chargeTiming: "charge_on_ship", buyer: BUYER }),
      (err) => err.code === "invalid_reservation_quantity",
    );
  });
  await seedPreorderVariant(orgId, store, variant, "2026-11-20");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const reservation = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    const cancelled = await cancelReservation(c, orgId, provider, reservation.id);
    assert.equal(cancelled.status, "cancelled");
    const { rows: [intent] } = await c.query("SELECT status FROM payment_intents WHERE id = $1", [reservation.payment_intent_id]);
    assert.equal(intent.status, "cancelled", "the hold is voided, no money moves");
    const again = await cancelReservation(c, orgId, provider, reservation.id);
    assert.equal(again.status, "cancelled", "cancel is idempotent");
    const listed = await listReservations(c, orgId, { storeId: store.id, status: "cancelled" });
    assert.equal(listed.length, 1);
  });
});

test("preorder sweep captures due holds and expires stale ones", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variant, customer } = await seedStore(orgId, "pre-sweep");
  await seedPreorderVariant(orgId, store, variant, "2026-11-01");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const due = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    const future = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    // The second reservation shares the variant's available_from
    // (2026-11-01), so push its date out: it is the not-yet-due one.
    await c.query("UPDATE preorder_reservations SET available_from = '2026-12-01' WHERE id = $1", [future.id]);
    const sweep = await sweepPreorderCaptures(c, orgId, provider, { asOf: new Date("2026-11-08T00:00:00Z") });
    assert.equal(sweep.captured.length, 1);
    assert.equal(sweep.captured[0].id, due.id);
    assert.equal(sweep.failed.length, 0);
    assert.equal((await getReservation(c, orgId, future.id)).status, "reserved", "not due yet — the hold stays");
    const empty = await sweepPreorderCaptures(c, orgId, provider, { asOf: new Date("2026-11-08T00:00:00Z") });
    assert.equal(empty.captured.length, 0, "nothing due twice");
    // Stale: a reserved hold whose availability passed 30+ days ago.
    const stale = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    await c.query("UPDATE preorder_reservations SET available_from = '2026-09-01' WHERE id = $1", [stale.id]);
    const expired = await expireReservations(c, orgId, { provider, asOf: new Date("2026-11-08T00:00:00Z") });
    assert.equal(expired.length, 1);
    assert.equal(expired[0].id, stale.id);
    assert.equal(expired[0].status, "expired");
    assert.equal(expired[0].holdVoided, true);
    const { rows: [intent] } = await c.query("SELECT status FROM payment_intents WHERE id = $1", [stale.payment_intent_id]);
    assert.equal(intent.status, "cancelled");
  });
});

test("preorder PDP disclosure names the kind, the date and the charge timing", { skip: !hasDb && skipReason }, async () => {
  const preorder = renderAvailabilityDisclosure({ availabilityKind: "preorder", availableFrom: "2026-11-20", chargeTiming: "charge_on_ship", productKind: "physical" });
  assert.match(preorder, /Pre-order/);
  assert.match(preorder, /2026-11-20/);
  assert.match(preorder, /authorized now and charged when your order ships/);
  assert.doesNotMatch(preorder, /Digital delivery/);
  const backorderNow = renderAvailabilityDisclosure({ availabilityKind: "backorder", availableFrom: "2026-12-01", chargeTiming: "authorize_now", productKind: "physical" });
  assert.match(backorderNow, /Back-order/);
  assert.match(backorderNow, /charged now/);
  const digital = renderAvailabilityDisclosure({ availabilityKind: "in_stock", productKind: "digital" });
  assert.match(digital, /Digital delivery — no shipping/);
  const plain = renderAvailabilityDisclosure({ availabilityKind: "in_stock", productKind: "physical" });
  assert.equal(plain, "", "an in-stock physical variant discloses nothing extra");
});

test("preorder RLS: org B sees nothing of org A, and an unset org sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store, variant, customer } = await seedStore(orgA, "pre-rls");
  await seedPreorderVariant(orgA, store, variant, "2026-11-20");
  let reservationId;
  await asOrg(setupCtx.app, orgA, async (c) => {
    const reservation = await createReservation(c, orgA, {
      provider, storeId: store.id, variantId: variant.id, customerId: customer.id,
      quantity: 1, chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    reservationId = reservation.id;
  });
  await asOrg(setupCtx.app, orgB, async (c) => {
    assert.deepEqual(await listReservations(c, orgB, {}), []);
    await assert.rejects(getReservation(c, orgB, reservationId), (err) => err.code === "preorder_reservation_not_found");
  });
  await asOrg(setupCtx.app, null, async (c) => {
    assert.deepEqual(await listReservations(c, orgA, {}), [], "unset org sees nothing");
  });
});
