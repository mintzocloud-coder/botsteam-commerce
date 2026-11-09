import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  merchantOrders,
  merchantOrderLines,
  paymentIntents,
  merchantOrderInsertSchema,
  paymentIntentInsertSchema,
  paymentEventInsertSchema,
  refundInsertSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-04. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TENANT_TABLES = ["merchant_orders", "merchant_order_lines", "payment_intents", "payment_events", "supplier_purchases", "fulfillments", "tracking_events", "return_requests", "refunds"];
const TABLES = [...TENANT_TABLES, "state_transitions"];
const EXPECTED_COLUMNS = {
  state_transitions: ["id", "entity", "from_status", "to_status"],
  merchant_orders: ["id", "store_id", "checkout_id", "order_number", "status", "total_minor", "currency", "customer_id", "created_at", "updated_at", "freight_minor", "tax_minor", "discount_minor", "price_quote_id"],
  merchant_order_lines: ["id", "order_id", "variant_id", "quote_id", "quantity", "unit_price_minor", "line_total_minor", "currency", "created_at", "updated_at"],
  payment_intents: ["id", "order_id", "provider", "provider_intent_id", "amount_minor", "currency", "status", "created_at", "updated_at"],
  payment_events: ["id", "payment_intent_id", "event_type", "provider_event_id", "amount_minor", "currency", "payload", "received_at", "created_at", "applied", "apply_error"],
  supplier_purchases: ["id", "order_id", "supplier_id", "supplier_order_ref", "status", "cost_minor", "currency", "created_at", "updated_at"],
  fulfillments: ["id", "order_id", "supplier_purchase_id", "status", "tracking_number", "carrier", "shipped_at", "delivered_at", "created_at", "updated_at"],
  tracking_events: ["id", "fulfillment_id", "event_type", "location", "occurred_at", "created_at", "carrier_event_id", "source", "payload_hash"],
  return_requests: ["id", "order_id", "reason", "status", "requested_by", "created_at", "updated_at", "rma_number", "reason_key"],
  refunds: ["id", "order_id", "return_request_id", "payment_intent_id", "amount_minor", "currency", "status", "provider_refund_id", "created_at", "updated_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function insertStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const brandId = randomUUID();
  await client.query("INSERT INTO brands (id, org_id, slug, name) VALUES ($1, $2, $3, $4)", [brandId, orgId, `${slug}-brand`, `${slug} Brand`]);
  const storeId = randomUUID();
  await client.query(
    "INSERT INTO stores (id, org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [storeId, orgId, brandId, `${slug}-store`, `${slug} Store`, "USD", "US"],
  );
  return { brandId, storeId };
}

async function insertVariant(client, storeId, brandId, slug, priceMinor) {
  const productId = randomUUID();
  await client.query("INSERT INTO products (id, store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, $5, 'active')", [
    productId, storeId, brandId, slug, slug,
  ]);
  const variantId = randomUUID();
  await client.query("INSERT INTO product_variants (id, product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'USD', 'active')", [
    variantId, productId, `${slug}-SKU`, priceMinor,
  ]);
  return { productId, variantId };
}

async function insertSupplier(client, orgId, name) {
  const supplierId = randomUUID();
  await client.query("INSERT INTO suppliers (id, org_id, name, adapter, status) VALUES ($1, $2, $3, 'cj', 'active')", [supplierId, orgId, name]);
  return supplierId;
}

/** Checkout chain (P1-03) + order with 2 lines (qty 2 + 1 at 1999 = 5997). */
async function insertOrderChain(client, orgId, slug, orderNumber) {
  const { brandId, storeId } = await insertStore(client, orgId, slug);
  const v1 = await insertVariant(client, storeId, brandId, `${slug}-a`, 1999);
  const v2 = await insertVariant(client, storeId, brandId, `${slug}-b`, 1999);
  const quote1 = randomUUID();
  const quote2 = randomUUID();
  await client.query(
    "INSERT INTO price_quotes (id, variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 1999, 'USD', now(), now() + interval '1 hour'), ($3, $4, 1999, 'USD', now(), now() + interval '1 hour')",
    [quote1, v1.variantId, quote2, v2.variantId],
  );
  const cartId = randomUUID();
  await client.query(
    "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day')",
    [cartId, storeId, tokenHash(`${slug}-cart`)],
  );
  await client.query(
    "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD'), ($1, $3, 1, 1999, 'USD')",
    [cartId, v1.variantId, v2.variantId],
  );
  const checkoutId = randomUUID();
  await client.query(
    "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')",
    [checkoutId, cartId],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD'), ($1, $4, $5, 1, 1999, 'USD')",
    [checkoutId, v1.variantId, quote1, v2.variantId, quote2],
  );
  const orderId = randomUUID();
  await client.query(
    "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency) VALUES ($1, $2, $3, $4, 'USD')",
    [orderId, storeId, checkoutId, orderNumber],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD'), ($1, $4, $5, 1, 1999, 'USD')",
    [orderId, v1.variantId, quote1, v2.variantId, quote2],
  );
  return { brandId, storeId, variantId1: v1.variantId, variantId2: v2.variantId, productId1: v1.productId, quote1, quote2, cartId, checkoutId, orderId };
}

test("p1-04: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 10, "all 10 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-04: RLS is enabled AND forced on the 9 tenant tables; state_transitions has no RLS by design", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 10);
  for (const row of rows) {
    if (row.relname === "state_transitions") {
      assert.equal(row.relrowsecurity, false, "state_transitions is global config — no RLS by design");
      continue;
    }
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-04: one org_isolation policy per tenant table + state machine seeded (63 transitions)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TENANT_TABLES],
  );
  assert.equal(rows.length, 9, "org_isolation policy on every tenant table");
  // Only the six P1-04 entities are asserted here; later items add their
  // own entities (P1-05 adds inbox/outbox) and own the running total.
  const counts = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('merchant_orders', 'payment_intents', 'supplier_purchases', 'fulfillments', 'return_requests', 'refunds') GROUP BY entity ORDER BY entity",
  );
  const expected = { fulfillments: 10, merchant_orders: 17, payment_intents: 14, refunds: 4, return_requests: 7, supplier_purchases: 11 }; // merchant_orders 15 + 2 partial-refund edges (0034, P3-07); fulfillments 9 + 1 shipped->cancelled edge (0074)
  assert.equal(counts.rows.length, 6);
  for (const row of counts.rows) {
    assert.equal(row.n, expected[row.entity], `${row.entity} transitions`);
  }
});

test("p1-04: full order lifecycle — order, payment, supplier, fulfillment, return, refund", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, "lifecycle", "ORD-0001"));
  const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId, "CJ Test"));

  // Order total is trigger-maintained from the lines: 2x1999 + 1x1999 = 5997.
  const order = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [ids.orderId]);
    return rows[0];
  });
  assert.equal(order.status, "placed");
  assert.equal(order.total_minor, 5997);

  // Payment: intent must equal the order total; event is append-only.
  const intentId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query(
      "INSERT INTO payment_intents (id, order_id, provider, provider_intent_id, amount_minor, currency) VALUES ($1, $2, 'razorpay', 'order_TEST123', 5997, 'USD')",
      [intentId, ids.orderId],
    );
    await client.query(
      "INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency, payload) VALUES ($1, 'captured', 'evt_1', 5997, 'USD', '{\"method\": \"upi\"}')",
      [intentId],
    );
    await client.query("UPDATE payment_intents SET status = 'processing' WHERE id = $1", [intentId]);
    await client.query("UPDATE payment_intents SET status = 'succeeded' WHERE id = $1", [intentId]);
    await client.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [ids.orderId]);
    await client.query("UPDATE merchant_orders SET status = 'processing' WHERE id = $1", [ids.orderId]);
  });

  // Supplier purchase + fulfillment walk their machines to delivered.
  const purchaseId = randomUUID();
  const fulfillmentId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query(
      "INSERT INTO supplier_purchases (id, order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, $3, 1798, 'USD')",
      [purchaseId, ids.orderId, supplierId],
    );
    await client.query("UPDATE supplier_purchases SET status = 'placed', supplier_order_ref = 'CJ-ORD-1' WHERE id = $1", [purchaseId]);
    await client.query("UPDATE supplier_purchases SET status = 'confirmed' WHERE id = $1", [purchaseId]);
    await client.query("UPDATE supplier_purchases SET status = 'shipped' WHERE id = $1", [purchaseId]);
    await client.query("UPDATE supplier_purchases SET status = 'delivered' WHERE id = $1", [purchaseId]);
    await client.query(
      "INSERT INTO fulfillments (id, order_id, supplier_purchase_id, tracking_number, carrier) VALUES ($1, $2, $3, 'TRK-1', 'Delhivery')",
      [fulfillmentId, ids.orderId, purchaseId],
    );
    await client.query("UPDATE fulfillments SET status = 'packed' WHERE id = $1", [fulfillmentId]);
    await client.query("UPDATE fulfillments SET status = 'shipped', shipped_at = now() WHERE id = $1", [fulfillmentId]);
    await client.query(
      "INSERT INTO tracking_events (fulfillment_id, event_type, location, occurred_at) VALUES ($1, 'in_transit', 'Mumbai', now())",
      [fulfillmentId],
    );
    await client.query("UPDATE fulfillments SET status = 'delivered', delivered_at = now() WHERE id = $1", [fulfillmentId]);
    await client.query("UPDATE merchant_orders SET status = 'fulfilled' WHERE id = $1", [ids.orderId]);
    await client.query("UPDATE merchant_orders SET status = 'delivered' WHERE id = $1", [ids.orderId]);
  });

  // Return + partial refund; order moves to partially_refunded.
  const returnId = randomUUID();
  const refundId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO return_requests (id, order_id, reason, requested_by) VALUES ($1, $2, 'size too small', 'customer-1')", [
      returnId, ids.orderId,
    ]);
    await client.query("UPDATE return_requests SET status = 'approved' WHERE id = $1", [returnId]);
    await client.query("UPDATE return_requests SET status = 'received' WHERE id = $1", [returnId]);
    await client.query("UPDATE return_requests SET status = 'completed' WHERE id = $1", [returnId]);
    await client.query(
      "INSERT INTO refunds (id, order_id, return_request_id, payment_intent_id, amount_minor, currency, provider_refund_id) VALUES ($1, $2, $3, $4, 1999, 'USD', 'rfnd_1')",
      [refundId, ids.orderId, returnId, intentId],
    );
    await client.query("UPDATE refunds SET status = 'succeeded' WHERE id = $1", [refundId]);
    await client.query("UPDATE merchant_orders SET status = 'partially_refunded' WHERE id = $1", [ids.orderId]);
  });

  // Drizzle typed read of the final state.
  const db = createDrizzle(ctx.app);
  const final = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    const [o] = await tx.select().from(merchantOrders).where(sql`id = ${ids.orderId}`);
    const lines = await tx.select().from(merchantOrderLines).where(sql`order_id = ${ids.orderId}`);
    const [pi] = await tx.select().from(paymentIntents).where(sql`id = ${intentId}`);
    return { o, lines, pi };
  });
  assert.equal(final.o.status, "partially_refunded");
  assert.equal(final.o.totalMinor, 5997);
  assert.deepEqual(final.lines.map((l) => l.lineTotalMinor).sort((a, b) => a - b), [1999, 3998]);
  assert.equal(final.pi.status, "succeeded");
});

test("p1-04: state machine rejects illegal transitions and illegal initial statuses", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, "machine", "ORD-0002"));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE merchant_orders SET status = 'delivered' WHERE id = $1", [ids.orderId]),
      /illegal status transition placed -> delivered/,
      "placed -> delivered must fail",
    );
  });
  // A legal transition must succeed (placed -> cancelled).
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE merchant_orders SET status = 'cancelled' WHERE id = $1", [ids.orderId]);
    const { rows } = await client.query("SELECT status FROM merchant_orders WHERE id = $1", [ids.orderId]);
    assert.equal(rows[0].status, "cancelled", "placed -> cancelled is legal");
  });
  // Terminal state cannot move.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE merchant_orders SET status = 'paid' WHERE id = $1", [ids.orderId]),
      /illegal status transition cancelled -> paid/,
      "cancelled -> paid must fail",
    );
  });
  // Illegal initial status on INSERT.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency) VALUES ($1, $2, 'ORD-ILLEGAL', 'paid', 'USD')",
        [ids.storeId, ids.checkoutId],
      ),
      /illegal initial status paid/,
      "inserting an order as 'paid' must fail",
    );
  });
});

test("p1-04: payment amount fence — intent must equal the order total; one active intent per order", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, "fence", "ORD-0003"));
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO payment_intents (order_id, provider, amount_minor, currency) VALUES ($1, 'razorpay', 5996, 'USD')", [ids.orderId]),
      /must equal the order total/,
      "amount 1 minor unit short must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO payment_intents (order_id, provider, amount_minor, currency) VALUES ($1, 'razorpay', 5997, 'EUR')", [ids.orderId]),
      /must equal the order total/,
      "wrong currency must fail",
    );
  });
  const intentId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO payment_intents (id, order_id, provider, amount_minor, currency) VALUES ($1, $2, 'stripe', 5997, 'USD')", [
      intentId, ids.orderId,
    ]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO payment_intents (order_id, provider, amount_minor, currency) VALUES ($1, 'razorpay', 5997, 'USD')", [ids.orderId]),
      /duplicate key/,
      "second active intent must fail",
    );
  });
  // Cancelling the first intent frees the slot.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE payment_intents SET status = 'cancelled' WHERE id = $1", [intentId]);
    const { rows } = await client.query(
      "INSERT INTO payment_intents (order_id, provider, amount_minor, currency) VALUES ($1, 'razorpay', 5997, 'USD') RETURNING id",
      [ids.orderId],
    );
    assert.equal(rows.length, 1);
  });
});

test("p1-04: refund ceiling — cumulative refunds can never exceed the order total", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, "ceiling", "ORD-0004"));
  const intentId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO payment_intents (id, order_id, provider, amount_minor, currency) VALUES ($1, $2, 'razorpay', 5997, 'USD')", [
      intentId, ids.orderId,
    ]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency) VALUES ($1, $2, 5998, 'USD')", [ids.orderId, intentId]),
      /exceed the order total/,
      "refund of 5998 on a 5997 order must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency) VALUES ($1, $2, 5997, 'USD')", [ids.orderId, intentId]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency) VALUES ($1, $2, 1, 'USD')", [ids.orderId, intentId]),
      /exceed the order total/,
      "any further refund after a full refund must fail",
    );
  });
});

test("p1-04: payment and tracking events are append-only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, "append", "ORD-0005"));
  const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId, "CJ Append"));
  const intentId = randomUUID();
  const purchaseId = randomUUID();
  const fulfillmentId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO payment_intents (id, order_id, provider, amount_minor, currency) VALUES ($1, $2, 'razorpay', 5997, 'USD')", [
      intentId, ids.orderId,
    ]);
    await client.query(
      "INSERT INTO payment_events (payment_intent_id, event_type, provider_event_id, amount_minor, currency) VALUES ($1, 'captured', 'evt_1', 5997, 'USD')",
      [intentId],
    );
    await client.query("INSERT INTO supplier_purchases (id, order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, $3, 1798, 'USD')", [
      purchaseId, ids.orderId, supplierId,
    ]);
    await client.query("INSERT INTO fulfillments (id, order_id, supplier_purchase_id) VALUES ($1, $2, $3)", [fulfillmentId, ids.orderId, purchaseId]);
    await client.query("INSERT INTO tracking_events (fulfillment_id, event_type, occurred_at) VALUES ($1, 'label_created', now())", [fulfillmentId]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE payment_events SET event_type = 'failed' WHERE payment_intent_id = $1", [intentId]),
      /append-only/,
      "editing a payment event must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("DELETE FROM payment_events WHERE payment_intent_id = $1", [intentId]),
      /append-only/,
      "deleting a payment event must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE tracking_events SET event_type = 'delivered' WHERE fulfillment_id = $1", [fulfillmentId]),
      /append-only/,
      "editing a tracking event must fail",
    );
  });
  // Order lines are immutable too.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE merchant_order_lines SET quantity = 1 WHERE order_id = $1", [ids.orderId]),
      /immutable/,
      "editing an order line must fail",
    );
  });
});

test("p1-04: RLS isolation — each org sees only its own orders and events, unset sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "orga"], [orgB, "orgb"]]) {
    const ids = await asOrg(ctx.app, orgId, (c) => insertOrderChain(c, orgId, slug, `ORD-${slug.toUpperCase()}`));
    const supplierId = await asOrg(ctx.app, orgId, (c) => insertSupplier(c, orgId, `CJ ${slug}`));
    const intentId = randomUUID();
    await asOrg(ctx.app, orgId, async (client) => {
      await client.query("INSERT INTO payment_intents (id, order_id, provider, amount_minor, currency) VALUES ($1, $2, 'razorpay', 5997, 'USD')", [
        intentId, ids.orderId,
      ]);
      await client.query("INSERT INTO payment_events (payment_intent_id, event_type, amount_minor, currency) VALUES ($1, 'captured', 5997, 'USD')", [
        intentId,
      ]);
      await client.query("INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 1798, 'USD')", [
        ids.orderId, supplierId,
      ]);
      const { rows: [p] } = await client.query("SELECT id FROM supplier_purchases WHERE order_id = $1", [ids.orderId]);
      await client.query("INSERT INTO fulfillments (order_id, supplier_purchase_id) VALUES ($1, $2)", [ids.orderId, p.id]);
      const { rows: [f] } = await client.query("SELECT id FROM fulfillments WHERE order_id = $1", [ids.orderId]);
      await client.query("INSERT INTO tracking_events (fulfillment_id, event_type, occurred_at) VALUES ($1, 'label_created', now())", [f.id]);
      await client.query("INSERT INTO return_requests (order_id, reason) VALUES ($1, 'defective')", [ids.orderId]);
      await client.query("INSERT INTO refunds (order_id, payment_intent_id, amount_minor, currency) VALUES ($1, $2, 1999, 'USD')", [
        ids.orderId, intentId,
      ]);
    });
  }
  for (const [orgId, label] of [[orgA, "orga"], [orgB, "orgb"]]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TENANT_TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    for (const t of TENANT_TABLES) {
      assert.equal(counts[t], t === "merchant_order_lines" ? 2 : 1, `${label} sees 1 row in ${t} (lines: 2)`);
    }
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const out = {};
    for (const t of TENANT_TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TENANT_TABLES) {
    assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
  }
});

test("p1-04: Zod rejects bad provider, zero refund, bad event type; order total cannot be smuggled in", { skip: !hasDb && skipReason }, () => {
  assert.equal(paymentIntentInsertSchema.safeParse({ orderId: randomUUID(), provider: "paypal", amountMinor: 100, currency: "USD" }).success, false);
  assert.equal(refundInsertSchema.safeParse({ orderId: randomUUID(), paymentIntentId: randomUUID(), amountMinor: 0, currency: "USD" }).success, false);
  assert.equal(
    paymentEventInsertSchema.safeParse({ paymentIntentId: randomUUID(), eventType: "charged_back", amountMinor: 100, currency: "USD" }).success,
    false,
  );
  const parsed = merchantOrderInsertSchema.safeParse({
    storeId: randomUUID(), checkoutId: randomUUID(), orderNumber: "ORD-1", currency: "USD", totalMinor: 1,
  });
  assert.equal(parsed.success, true);
  assert.equal("totalMinor" in parsed.data, false, "order total is trigger-maintained, not caller-supplied");
});
