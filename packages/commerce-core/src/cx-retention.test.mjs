// Real-Postgres tests for the Wave 0063 retention engine
// (cx-retention.mjs): abandoned carts, cart recovery, winback
// offers and replenishment reminders.
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0063_retention node --test packages/commerce-core/src/cx-retention.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
//
// Admin notes (for the later integration agent):
// - The recovery reminder payload carries cart_id + recoverUrl
//   `/cart/recover?cart_id=<id>`. The raw cart token is never
//   stored (only its sha256 hash), so no token-bearing link can
//   be built; the storefront must add that route, resolving the
//   cart by id scoped to the store, for an abandoned cart only.
// - A winback loyalty-points offer is offered in the message
//   only — no points are granted here; granting belongs to the
//   loyalty module. A winback promotion offer is floor-checked
//   before anything is queued.
// - Replenishment never charges: the subscription's next charge
//   date is untouched and no d2c_subscription_orders row appears.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  markAbandonedCarts,
  queueCartRecoveryReminder,
  recordCartRecovered,
  sendWinbackOffer,
  sendWinbackBatch,
  queueReplenishmentReminders,
  listRetentionEvents,
  isAbandonedCartRetentionEnabled,
  setAbandonedCartRetentionEnabled,
  DEFAULT_ABANDONED_CART_THRESHOLD_HOURS,
} from "./cx-retention.mjs";
import { detectChurnSignals, listChurnSignals } from "./p1.mjs";
import { createWorkflow, WORKFLOW_TRIGGERS } from "./ai-workflows.mjs";
import { createPromotion, activatePromotion } from "./promotions.mjs";
import { walkMachine } from "./ai-manager.mjs";

let ctx;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function setPolicy(client, orgId) {
  await client.query(
    `INSERT INTO ai_policies (org_id, authority_mode, margin_floor_bps, daily_ad_budget_minor, price_min_bps, price_max_bps, approved_suppliers, allowed_regions, is_active)
     VALUES ($1, 'bounded_autonomy', 1000, 0, 0, 20000, '[]'::jsonb, '[]'::jsonb, true)
     ON CONFLICT (org_id, authority_mode) DO UPDATE SET is_active = true`,
    [orgId],
  );
}

async function seedStore(client, orgId, slug) {
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [store.id, brand.id, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`],
  );
  const { rows: [supplier] } = await client.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
  const { rows: [sp] } = await client.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
  await client.query(
    "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)",
    [variant.id, sp.id],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
    [variant.id],
  );
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, `${slug}-buyer@example.test`, `${slug} Buyer`],
  );
  return { store, variant, quote, customer };
}

async function seedCart(client, store, variant, { customerId = null, hoursAgo = 30, withItems = true, slug }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, customer_id, currency, expires_at, created_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day', now() - ($4 || ' hours')::interval) RETURNING id",
    [store.id, tokenHash(`${slug}-cart`), customerId, `${hoursAgo}`],
  );
  if (withItems) {
    await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
    await client.query("UPDATE cart_items SET created_at = now() - ($1 || ' hours')::interval WHERE cart_id = $2", [`${hoursAgo}`, cart.id]);
  }
  return cart;
}

async function seedPaidOrder(client, orgId, store, variant, quote, customer, daysAgo) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, customer_id, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`order-cart-${randomUUID()}`), customer.id],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, total_minor, created_at)
     VALUES ($1, $2, $3, 'placed', 'USD', $4, 1999, now() - ($5 || ' days')::interval) RETURNING id`,
    [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id, `${daysAgo}`],
  );
  await walkMachine(client, "merchant_orders", "merchant_orders", order.id, "paid");
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')",
    [order.id, variant.id, quote.id],
  );
  return { order, cart, checkout };
}

async function seedOrgStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  return seedStore(client, orgId, slug);
}

test("retention: markAbandonedCarts marks only stale active carts with items, and is idempotent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "mark"));
  const { store, variant, customer } = seeded;
  const stale = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, slug: "mark-stale" }));
  const fresh = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 2, slug: "mark-fresh" }));
  const empty = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, withItems: false, slug: "mark-empty" }));
  assert.equal(DEFAULT_ABANDONED_CART_THRESHOLD_HOURS, 24, "default threshold is 24h");
  const first = await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  assert.equal(first.marked.length, 1, "only the stale cart with items is marked");
  assert.equal(first.marked[0].cartId, stale.id);
  assert.equal(first.marked[0].totalMinor, 3998, "two items at 1999");
  assert.deepEqual(first.skippedDisabledStores, []);
  const status = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM carts WHERE id = $1", [stale.id]);
    return row.status;
  });
  assert.equal(status, "abandoned");
  const events = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "cart_abandoned" }));
  assert.equal(events.length, 1);
  assert.equal(events[0].cart_id, stale.id);
  assert.equal(events[0].payload.thresholdHours, 24);
  const second = await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  assert.equal(second.marked.length, 0, "re-running marks nothing new");
  const freshStatus = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM carts WHERE id = $1", [fresh.id]);
    return row.status;
  });
  assert.equal(freshStatus, "active", "fresh cart untouched");
  const emptyStatus = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM carts WHERE id = $1", [empty.id]);
    return row.status;
  });
  assert.equal(emptyStatus, "active", "empty cart untouched");
});

test("retention: a cart with a live order is never marked; a cancelled order does not protect it", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "mark-order"));
  const { store, variant, quote, customer } = seeded;
  const { order, cart } = await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, customer, 0));
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE carts SET status = 'active', created_at = now() - interval '30 hours' WHERE id = $1", [cart.id]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variant.id]);
    await c.query("UPDATE cart_items SET created_at = now() - interval '30 hours' WHERE cart_id = $1", [cart.id]);
  });
  const first = await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  assert.equal(first.marked.length, 0, "cart behind a paid order is not abandoned");
  await runAsOrg(orgId, (c) => c.query("UPDATE merchant_orders SET status = 'cancelled' WHERE id = $1", [order.id]));
  const second = await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  assert.equal(second.marked.length, 1, "a cancelled order no longer protects the cart");
  assert.equal(second.marked[0].cartId, cart.id);
});

test("retention: a store with the flag off is skipped and named", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "mark-flag"));
  const { store, variant, customer } = seeded;
  assert.equal(await runAsOrg(orgId, (c) => isAbandonedCartRetentionEnabled(c, orgId, store.id)), true, "missing flag row means enabled");
  await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, slug: "mark-flag-cart" }));
  await runAsOrg(orgId, (c) => setAbandonedCartRetentionEnabled(c, orgId, { storeId: store.id, enabled: false }));
  assert.equal(await runAsOrg(orgId, (c) => isAbandonedCartRetentionEnabled(c, orgId, store.id)), false);
  const result = await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  assert.equal(result.marked.length, 0);
  assert.deepEqual(result.skippedDisabledStores, [store.id]);
});

test("retention: recovery reminder queues via the test sender with a cart_id recover link; guest carts cannot be emailed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "recover"));
  const { store, variant, customer } = seeded;
  const cart = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, slug: "recover-cart" }));
  await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  const reminder = await runAsOrg(orgId, (c) => queueCartRecoveryReminder(c, orgId, store.id, cart.id, {}));
  assert.equal(reminder.queued, true);
  assert.ok(reminder.notificationId, "a notification row is queued");
  assert.equal(reminder.recoverUrl, `/cart/recover?cart_id=${cart.id}`, "link carries the cart_id — no token is stored to reuse");
  const notes = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT template, recipient, status, provider, payload FROM notifications WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].template, "cart_recovery_reminder");
  assert.equal(notes[0].recipient, "recover-buyer@example.test");
  assert.equal(notes[0].status, "queued", "QUEUED only — never claimed sent");
  assert.equal(notes[0].provider, "test");
  assert.equal(notes[0].payload.cartId, cart.id);
  const guest = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: null, hoursAgo: 30, slug: "recover-guest" }));
  await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  const guestReminder = await runAsOrg(orgId, (c) => queueCartRecoveryReminder(c, orgId, store.id, guest.id, {}));
  assert.equal(guestReminder.queued, false);
  assert.equal(guestReminder.reason, "no_recipient_email");
  const fresh = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 1, slug: "recover-fresh" }));
  await assert.rejects(
    runAsOrg(orgId, (c) => queueCartRecoveryReminder(c, orgId, store.id, fresh.id, {})),
    (err) => err.code === "retention_cart_not_abandoned",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => queueCartRecoveryReminder(c, orgId, store.id, randomUUID(), {})),
    (err) => err.code === "retention_cart_not_found",
  );
});

test("retention: recordCartRecovered writes only for a previously abandoned cart, and is idempotent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "recovered"));
  const { store, variant, quote, customer } = seeded;
  const cart = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, slug: "recovered-cart" }));
  await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  const { order } = await runAsOrg(orgId, async (c) => {
    const placed = await seedPaidOrder(c, orgId, store, variant, quote, customer, 0);
    await c.query("UPDATE checkout_sessions SET cart_id = $1 WHERE id = $2", [cart.id, placed.checkout.id]);
    return placed;
  });
  const first = await runAsOrg(orgId, (c) => recordCartRecovered(c, orgId, store.id, cart.id, order.id));
  assert.equal(first.recovered, true);
  assert.equal(first.event.kind, "cart_recovered");
  assert.equal(first.event.order_id, order.id);
  const again = await runAsOrg(orgId, (c) => recordCartRecovered(c, orgId, store.id, cart.id, order.id));
  assert.equal(again.recovered, false);
  assert.equal(again.reason, "already_recorded");
  const events = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "cart_recovered" }));
  assert.equal(events.length, 1, "one recovery event, not two");
  const plain = await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, slug: "recovered-plain" }));
  const { order: plainOrder } = await runAsOrg(orgId, async (c) => {
    const placed = await seedPaidOrder(c, orgId, store, variant, quote, customer, 0);
    await c.query("UPDATE checkout_sessions SET cart_id = $1 WHERE id = $2", [plain.id, placed.checkout.id]);
    return placed;
  });
  const neverAbandoned = await runAsOrg(orgId, (c) => recordCartRecovered(c, orgId, store.id, plain.id, plainOrder.id));
  assert.equal(neverAbandoned.recovered, false);
  assert.equal(neverAbandoned.reason, "cart_was_not_abandoned");
  const { order: otherOrder } = await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, customer, 0));
  await assert.rejects(
    runAsOrg(orgId, (c) => recordCartRecovered(c, orgId, store.id, cart.id, otherOrder.id)),
    (err) => err.code === "retention_order_not_for_cart",
  );
});

test("retention: winback loyalty offer queues, records the event, and actions the churn signal with what was sent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "winback"));
  const { store, variant, quote, customer } = seeded;
  await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, customer, 100));
  const signals = await runAsOrg(orgId, (c) => detectChurnSignals(c, orgId, store.id));
  assert.equal(signals.length, 1, "100 days quiet is an inactive_90d signal");
  assert.equal(signals[0].signal, "inactive_90d");
  const result = await runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, {
    offer: { kind: "loyalty_points", points: 250 },
    signalId: signals[0].id,
  }));
  assert.equal(result.offer.kind, "loyalty_points");
  assert.equal(result.offer.points, 250);
  assert.equal(result.marginFloor, null, "loyalty points need no floor check");
  assert.ok(result.notificationId);
  assert.equal(result.event.kind, "winback_sent");
  assert.equal(result.event.payload.offer.points, 250);
  const after = await runAsOrg(orgId, (c) => listChurnSignals(c, orgId, store.id, {}));
  assert.equal(after[0].status, "actioned");
  assert.equal(after[0].detail.retentionEventId, result.event.id, "signal detail links the retention event");
  assert.equal(after[0].detail.offer.points, 250, "signal detail records what was offered");
  const notes = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT template, status, provider FROM notifications WHERE org_id = $1", [orgId]);
    return rows;
  });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].template, "winback_offer");
  assert.equal(notes[0].status, "queued");
  assert.equal(notes[0].provider, "test");
});

test("retention: winback promotion below the margin floor is refused before anything is queued; above it sends", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "winback-floor"));
  const { store, variant, customer } = seeded;
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId);
    const { promotion } = await createPromotion(c, orgId, {
      storeId: store.id, name: "Winback 10%", kind: "percentage_discount", currency: "USD",
      rules: [{ scope: "cart", discountBps: 1000 }],
    });
    await activatePromotion(c, orgId, promotion.id);
    const { rows: [saved] } = await c.query("SELECT id FROM promotions WHERE org_id = $1", [orgId]);
    void saved;
  });
  const promotionId = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM promotions WHERE org_id = $1", [orgId]);
    return row.id;
  });
  // Cost 1000, floor 1000 bps -> floor price 1100. 999 breaks it.
  await assert.rejects(
    runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, {
      offer: { kind: "promotion", promotionId, variantId: variant.id, discountedPriceMinor: 999 },
    })),
    (err) => err.code === "winback_margin_floor_violated",
  );
  const refused = await runAsOrg(orgId, async (c) => {
    const { rows: n } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE org_id = $1", [orgId]);
    const { rows: e } = await c.query("SELECT COUNT(*)::int AS n FROM retention_events WHERE org_id = $1", [orgId]);
    return { notifications: n[0].n, events: e[0].n };
  });
  assert.deepEqual(refused, { notifications: 0, events: 0 }, "a refused offer queues nothing and records nothing");
  const ok = await runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, {
    offer: { kind: "promotion", promotionId, variantId: variant.id, discountedPriceMinor: 1500 },
  }));
  assert.equal(ok.marginFloor.passes, true);
  assert.equal(ok.marginFloor.floorPriceMinor, 1100);
  assert.equal(ok.event.payload.marginFloor.floorPriceMinor, 1100);
});

test("retention: winback promotion with unknown cost refuses as unknown, never guessed; invalid offers fail Zod", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "winback-unknown"));
  const { store, variant, customer } = seeded;
  await runAsOrg(orgId, async (c) => {
    await setPolicy(c, orgId);
    await c.query("DELETE FROM supplier_offers WHERE variant_id = $1", [variant.id]);
    const { promotion } = await createPromotion(c, orgId, {
      storeId: store.id, name: "Winback 10%", kind: "percentage_discount", currency: "USD",
      rules: [{ scope: "cart", discountBps: 1000 }],
    });
    await activatePromotion(c, orgId, promotion.id);
  });
  const promotionId = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM promotions WHERE org_id = $1", [orgId]);
    return row.id;
  });
  await assert.rejects(
    runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, {
      offer: { kind: "promotion", promotionId, variantId: variant.id, discountedPriceMinor: 1500 },
    })),
    (err) => err.code === "winback_margin_floor_unknown",
  );
  try {
    await runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, { offer: { kind: "loyalty_points", points: 0 } }));
    assert.fail("points of 0 must fail validation");
  } catch (err) {
    assert.equal(err.issues[0].path.join("."), "points");
  }
  try {
    await runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, { offer: { kind: "free_shipping" } }));
    assert.fail("an unknown offer kind must fail validation");
  } catch (err) {
    assert.equal(err.issues[0].path.join("."), "kind");
  }
});

test("retention: winback batch sends once per open signal and skips already-sent signals", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "winback-batch"));
  const { store, variant, quote, customer } = seeded;
  await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, customer, 100));
  const first = await runAsOrg(orgId, (c) => sendWinbackBatch(c, orgId, {}));
  assert.equal(first.stores, 1);
  assert.equal(first.sent.length, 1);
  assert.equal(first.sent[0].customerId, customer.id);
  assert.deepEqual(first.skipped, []);
  const second = await runAsOrg(orgId, (c) => sendWinbackBatch(c, orgId, {}));
  assert.equal(second.sent.length, 0, "the signal is actioned, so the second batch sends nothing");
  // A still-open signal with a winback already recorded for it is
  // skipped, not re-sent: seed a second churn customer, detect,
  // record a prior winback for that signal by hand, then batch.
  const { rows: [secondCustomer] } = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, 'second@example.test', 'Second Buyer', 'active') RETURNING id",
      [orgId],
    );
    return { rows: [row] };
  });
  await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, secondCustomer, 100));
  const signals = await runAsOrg(orgId, (c) => detectChurnSignals(c, orgId, store.id));
  assert.equal(signals.length, 1);
  assert.equal(signals[0].customer_id, secondCustomer.id);
  await runAsOrg(orgId, async (c) => {
    await c.query(
      `INSERT INTO retention_events (org_id, store_id, kind, customer_id, channel, payload)
       VALUES ($1, $2, 'winback_sent', $3, 'email', $4::jsonb)`,
      [orgId, store.id, secondCustomer.id, JSON.stringify({ signalId: signals[0].id, offer: { kind: "loyalty_points", points: 100 } })],
    );
  });
  const third = await runAsOrg(orgId, (c) => sendWinbackBatch(c, orgId, {}));
  assert.equal(third.sent.length, 0);
  assert.equal(third.skipped.length, 1);
  assert.equal(third.skipped[0].reason, "winback_already_sent");
});

test("retention: replenishment reminds ahead of a subscription charge and never charges", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "replenish-sub"));
  const { store, variant, customer } = seeded;
  const inThreeDays = new Date(Date.now() + 3 * 86400e3).toISOString().slice(0, 10);
  await runAsOrg(orgId, async (c) => {
    await c.query(
      "INSERT INTO d2c_subscriptions (org_id, store_id, customer_id, variant_id, quantity, interval, discount_bps, next_charge_date) VALUES ($1, $2, $3, $4, 1, 'monthly', 0, $5)",
      [orgId, store.id, customer.id, variant.id, inThreeDays],
    );
  });
  const result = await runAsOrg(orgId, (c) => queueReplenishmentReminders(c, orgId, { daysAhead: 7 }));
  assert.equal(result.sent.length, 1);
  assert.equal(result.sent[0].source, "subscription");
  const events = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "replenishment_sent" }));
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.source, "subscription");
  assert.equal(events[0].payload.interval, "monthly");
  assert.equal(events[0].payload.intervalDays, 30, "interval comes from the subscription record");
  assert.equal(events[0].payload.nextChargeDate, inThreeDays);
  const untouched = await runAsOrg(orgId, async (c) => {
    const { rows: [sub] } = await c.query("SELECT next_charge_date FROM d2c_subscriptions WHERE org_id = $1", [orgId]);
    const { rows: [orders] } = await c.query("SELECT COUNT(*)::int AS n FROM d2c_subscription_orders WHERE org_id = $1", [orgId]);
    return { nextChargeDate: sub.next_charge_date.toISOString().slice(0, 10), orders: orders.n };
  });
  assert.equal(untouched.nextChargeDate, inThreeDays, "the charge date does not move");
  assert.equal(untouched.orders, 0, "no charge is made — reminders only");
  const again = await runAsOrg(orgId, (c) => queueReplenishmentReminders(c, orgId, { daysAhead: 7 }));
  assert.equal(again.sent.length, 0);
  assert.equal(again.skipped.filter((s) => s.reason === "already_reminded").length, 1);
});

test("retention: replenishment from repeat-purchase gaps sends when due and skips single-order customers as unknown", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "replenish-repeat"));
  const { store, variant, quote, customer } = seeded;
  // Two paid orders 30 days apart, last one 28 days ago: the next
  // reorder is due in ~2 days, inside the 7-day window.
  await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, customer, 58));
  await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, customer, 28));
  const { rows: [single] } = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, 'single@example.test', 'Single Buyer', 'active') RETURNING id",
      [orgId],
    );
    return { rows: [row] };
  });
  await runAsOrg(orgId, (c) => seedPaidOrder(c, orgId, store, variant, quote, single, 10));
  const result = await runAsOrg(orgId, (c) => queueReplenishmentReminders(c, orgId, { daysAhead: 7 }));
  assert.equal(result.sent.length, 1, "only the repeat buyer is due");
  assert.equal(result.sent[0].source, "repeat_purchase");
  assert.equal(result.sent[0].customerId, customer.id);
  const events = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "replenishment_sent" }));
  assert.equal(events[0].payload.intervalDays, 30, "interval is the measured gap between the two paid orders");
  assert.deepEqual(events[0].payload.gapsDays, [30]);
  assert.equal(events[0].payload.orderCount, 2);
  const skippedSingle = result.skipped.find((s) => s.customerId === single.id);
  assert.ok(skippedSingle, "the single-order customer is named in skipped");
  assert.equal(skippedSingle.reason, "no_reorder_interval");
  const again = await runAsOrg(orgId, (c) => queueReplenishmentReminders(c, orgId, { daysAhead: 7 }));
  assert.equal(again.sent.length, 0);
  assert.equal(again.skipped.filter((s) => s.reason === "already_reminded").length, 1);
});

test("retention: workflow triggers churn and abandoned_cart exist and money actions are still refused", { skip: !hasDb && skipReason }, async () => {
  // NOTE: the JS trigger list is extended, but the ai_workflows
  // table still carries the migration-0041 CHECK listing only the
  // original six triggers, so a workflow with a new trigger cannot
  // be INSERTed until a follow-up migration widens that CHECK
  // (frozen for this wave: db-setup/migrate/state-total untouched).
  // What IS verifiable here: the triggers pass JS validation — a
  // money action on the new trigger is refused by the engine
  // before any insert is attempted — and an unknown trigger is
  // still refused with unknown_workflow_trigger.
  assert.ok(WORKFLOW_TRIGGERS.includes("churn"), "churn is a registered trigger");
  assert.ok(WORKFLOW_TRIGGERS.includes("abandoned_cart"), "abandoned_cart is a registered trigger");
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wf-retention", "WF Retention Org"]);
    await assert.rejects(
      createWorkflow(c, orgId, {
        name: "Bad", trigger: "churn", conditions: [],
        actions: [{ kind: "set_price", params: {} }],
      }),
      (err) => err.code === "workflow_money_action_refused",
    );
    await assert.rejects(
      createWorkflow(c, orgId, {
        name: "Bad", trigger: "abandoned_cart", conditions: [],
        actions: [{ kind: "move_money", params: {} }],
      }),
      (err) => err.code === "workflow_money_action_refused",
    );
    await assert.rejects(
      createWorkflow(c, orgId, {
        name: "Bad", trigger: "not_a_trigger", conditions: [],
        actions: [{ kind: "create_alert" }],
      }),
      (err) => err.code === "unknown_workflow_trigger",
    );
  });
});

test("retention: listRetentionEvents filters by kind and customer", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const seeded = await runAsOrg(orgId, (c) => seedOrgStore(c, orgId, "list-events"));
  const { store, variant, customer } = seeded;
  await runAsOrg(orgId, (c) => seedCart(c, store, variant, { customerId: customer.id, hoursAgo: 30, slug: "list-cart" }));
  await runAsOrg(orgId, (c) => markAbandonedCarts(c, orgId, {}));
  await runAsOrg(orgId, (c) => sendWinbackOffer(c, orgId, store.id, customer.id, { offer: { kind: "loyalty_points", points: 50 } }));
  const all = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, {}));
  assert.equal(all.length, 2);
  const abandoned = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "cart_abandoned" }));
  assert.equal(abandoned.length, 1);
  const winback = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "winback_sent", customerId: customer.id }));
  assert.equal(winback.length, 1);
  const none = await runAsOrg(orgId, (c) => listRetentionEvents(c, orgId, { kind: "winback_sent", customerId: randomUUID() }));
  assert.equal(none.length, 0);
});
