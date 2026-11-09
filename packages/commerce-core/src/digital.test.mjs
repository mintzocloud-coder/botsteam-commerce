// @botsteam-commerce/commerce-core — Wave 0067 (Builder A): digital product tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import {
  markProductDigital, markProductPhysical, digitalFreightExempt,
  issueDelivery, getDigitalDelivery, listDigitalDeliveries,
  verifyDownload, failDelivery, revokeDelivery,
} from "./digital.mjs";

const provider = createTestProvider({ webhookSecret: "digital-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");

async function seedStore(orgId, slug) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const variants = {};
    for (const [key, price] of [["digital", 2500], ["physical", 1999]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-${key}`, `${slug} ${key}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      variants[key] = { product, variant };
    }
    return { store, brand, variants };
  });
}

async function seedCheckout(orgId, store, lines) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`dig-cart-${randomUUID()}`)],
    );
    const quoteIds = {};
    for (const { variant, quantity, price } of lines) {
      const { rows: [quote] } = await c.query(
        "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
        [variant.id, price],
      );
      quoteIds[variant.id] = quote.id;
      await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variant.id, quantity, price]);
    }
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    for (const { variant, quantity, price } of lines) {
      await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variant.id, quoteIds[variant.id], quantity, price]);
    }
    return { cartId: cart.id, checkoutId: checkout.id, quoteIds };
  });
}

async function seedPlacedOrder(orgId, store, variant, quantity, price) {
  const { checkoutId, quoteIds } = await seedCheckout(orgId, store, [{ variant, quantity, price }]);
  return asOrg((await setupCtx).app, orgId, async (c) => {
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7) RETURNING id",
      [store.id, checkoutId, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variant.id, quoteIds[variant.id], quantity, price]);
    return { orderId: order.id, checkoutId, priced };
  });
}

async function payOrder(orgId, orderId) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    const session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
}

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

test("digital drift: state total 841, 4 delivery machine rows, RLS forced", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "672 + 63 (0067) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
    const { rows: [rows] } = await c.query("SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'digital_deliveries'");
    assert.equal(rows.n, 4);
    const { rows: [forced] } = await c.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relname = 'digital_deliveries' AND relforcerowsecurity = true",
    );
    assert.equal(forced.n, 1);
    const { rows: [kind] } = await c.query(
      "SELECT column_default AS d FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'product_kind'",
    );
    assert.match(kind.d, /physical/);
  });
});

test("digital freight: a digital-only checkout pays no freight and needs no shipping rule", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "dig-freight");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await markProductDigital(c, orgId, variants.digital.product.id);
  });
  // No shipping rule at all in this store: a physical checkout
  // would refuse, a digital-only checkout prices cleanly.
  const { checkoutId } = await seedCheckout(orgId, store, [{ variant: variants.digital.variant, quantity: 1, price: 2500 }]);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const exempt = await digitalFreightExempt(c, checkoutId);
    assert.equal(exempt.exempt, true);
    const priced = await priceCheckout(c, { checkoutId, country: "US" });
    assert.equal(priced.freightMinor, 0, "digital-only order has freight_minor 0");
    assert.equal(priced.subtotalMinor, 2500);
    assert.equal(priced.totalMinor, 2500, "no freight, no tax rule — the total is the subtotal");
    assert.equal(priced.shippingRuleId, null, "no shipping rule behind a digital quote");
  });
  const physicalCheckout = await seedCheckout(orgId, store, [{ variant: variants.physical.variant, quantity: 1, price: 1999 }]);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const exempt = await digitalFreightExempt(c, physicalCheckout.checkoutId);
    assert.equal(exempt.exempt, false);
    await assert.rejects(
      priceCheckout(c, { checkoutId: physicalCheckout.checkoutId, country: "US" }),
      (err) => err.code === "market_not_shippable",
      "a physical checkout still fails closed with no shipping rule",
    );
  });
  const mixedCheckout = await seedCheckout(orgId, store, [
    { variant: variants.digital.variant, quantity: 1, price: 2500 },
    { variant: variants.physical.variant, quantity: 1, price: 1999 },
  ]);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const exempt = await digitalFreightExempt(c, mixedCheckout.checkoutId);
    assert.equal(exempt.exempt, false);
    assert.match(exempt.reason, /mixed_cart/);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: mixedCheckout.checkoutId, country: "US" });
    assert.equal(priced.freightMinor, 499, "a mixed cart still ships — and pays freight — for its physical lines");
  });
});

test("digital issue: paid order only, digests only, token verifies, revoke blocks", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "dig-issue");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await markProductDigital(c, orgId, variants.digital.product.id);
  });
  const { orderId } = await seedPlacedOrder(orgId, store, variants.digital.variant, 1, 2500);
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      issueDelivery(c, orgId, { orderId, variantId: variants.digital.variant.id }),
      (err) => err.code === "digital_order_not_paid",
      "no license key on an unpaid order",
    );
  });
  await payOrder(orgId, orderId);
  let deliveryId;
  let downloadToken;
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { delivery, licenseKey, downloadToken: token } = await issueDelivery(c, orgId, { orderId, variantId: variants.digital.variant.id });
    deliveryId = delivery.id;
    downloadToken = token;
    assert.equal(delivery.status, "delivered");
    assert.ok(delivery.delivered_at, "delivered_at is set at issue");
    assert.ok(licenseKey.startsWith("LIC-"), "the raw key is shown once");
    assert.ok(token.length > 20, "the raw token is shown once");
    const { rows: [stored] } = await c.query("SELECT license_key_hash, download_token_hash FROM digital_deliveries WHERE id = $1", [delivery.id]);
    assert.equal(stored.license_key_hash, tokenHash(licenseKey), "only the sha256 digest is stored");
    assert.equal(stored.download_token_hash, tokenHash(token));
    assert.notEqual(stored.license_key_hash, licenseKey);
    assert.notEqual(stored.download_token_hash, token);
    const good = await verifyDownload(c, orgId, delivery.id, token);
    assert.deepEqual(good, { valid: true, reason: null });
    const bad = await verifyDownload(c, orgId, delivery.id, "not-the-token");
    assert.deepEqual(bad, { valid: false, reason: "download_token_mismatch" });
    await assert.rejects(
      issueDelivery(c, orgId, { orderId, variantId: variants.digital.variant.id }),
      (err) => err.code === "digital_delivery_exists",
      "the raw key cannot be re-issued",
    );
    const listed = await listDigitalDeliveries(c, orgId, { orderId, status: "delivered" });
    assert.equal(listed.length, 1);
  });
  await asOrg(setupCtx.app, orgId, async (c) => {
    const revoked = await revokeDelivery(c, orgId, deliveryId);
    assert.equal(revoked.status, "revoked");
    const check = await verifyDownload(c, orgId, deliveryId, downloadToken);
    assert.deepEqual(check, { valid: false, reason: "delivery_revoked" }, "a revoked delivery never validates, even with the right token");
    const again = await revokeDelivery(c, orgId, deliveryId);
    assert.equal(again.status, "revoked", "revoke is idempotent");
    await assert.rejects(
      getDigitalDelivery(c, orgId, randomUUID()),
      (err) => err.code === "digital_delivery_not_found",
    );
  });
});

test("digital mark: blocked while physical fulfilment is outstanding, and a physical product cannot be delivered", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "dig-mark");
  const { orderId } = await seedPlacedOrder(orgId, store, variants.physical.variant, 1, 1999);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, "Test Supplier"]);
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, status, cost_minor, currency) VALUES ($1, $2, 'draft', 1000, 'USD') RETURNING id",
      [orderId, supplier.id],
    );
    await c.query("INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending')", [orderId, purchase.id]);
    await assert.rejects(
      markProductDigital(c, orgId, variants.physical.product.id),
      (err) => err.code === "digital_physical_fulfilment_exists",
      "a fulfilment is still in flight for this product",
    );
    await c.query("DELETE FROM fulfillments WHERE order_id = $1", [orderId]);
    const marked = await markProductDigital(c, orgId, variants.physical.product.id);
    assert.equal(marked.product_kind, "digital");
    const back = await markProductPhysical(c, orgId, variants.physical.product.id);
    assert.equal(back.product_kind, "physical");
  });
  await payOrder(orgId, orderId);
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      issueDelivery(c, orgId, { orderId, variantId: variants.physical.variant.id }),
      (err) => err.code === "digital_product_not_digital",
      "a physical product gets no digital delivery",
    );
    const failed = await issueDelivery(c, orgId, { orderId, variantId: variants.digital.variant.id }).catch(() => null);
    assert.equal(failed, null, "the order has no line for the digital variant");
  });
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [delivery] } = await c.query(
      `INSERT INTO digital_deliveries (org_id, store_id, order_id, variant_id, product_id, status)
       VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
      [orgId, store.id, orderId, variants.digital.variant.id, variants.digital.product.id],
    );
    const failed = await failDelivery(c, orgId, delivery.id);
    assert.equal(failed.status, "failed");
    const check = await verifyDownload(c, orgId, delivery.id, "anything");
    assert.deepEqual(check, { valid: false, reason: "delivery_failed" });
    await assert.rejects(
      revokeDelivery(c, orgId, delivery.id),
      (err) => err.code === "invalid_transition",
      "failed -> revoked is not an edge",
    );
  });
});

test("digital RLS: org B sees nothing of org A, and an unset org sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { store, variants } = await seedStore(orgA, "dig-rls");
  await asOrg(setupCtx.app, orgA, async (c) => {
    await markProductDigital(c, orgA, variants.digital.product.id);
  });
  const { orderId } = await seedPlacedOrder(orgA, store, variants.digital.variant, 1, 2500);
  await payOrder(orgA, orderId);
  let deliveryId;
  await asOrg(setupCtx.app, orgA, async (c) => {
    const { delivery } = await issueDelivery(c, orgA, { orderId, variantId: variants.digital.variant.id });
    deliveryId = delivery.id;
  });
  await asOrg(setupCtx.app, orgB, async (c) => {
    assert.deepEqual(await listDigitalDeliveries(c, orgB, {}), []);
    await assert.rejects(getDigitalDelivery(c, orgB, deliveryId), (err) => err.code === "digital_delivery_not_found");
  });
  await asOrg(setupCtx.app, null, async (c) => {
    assert.deepEqual(await listDigitalDeliveries(c, orgA, {}), [], "unset org sees nothing");
  });
});
