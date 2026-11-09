// @botsteam-commerce/commerce-core — multi-vendor, reseller, affiliate,
// wholesale dropshipping, corporate gifting, omnichannel tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { priceCheckout } from "./pricing.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";
import {
  createCompany, approveCompany, createRfq, submitRfq, createQuotation,
  sendQuotation, acceptQuotation, createPurchaseOrder, submitPurchaseOrder,
  approvePurchaseOrder, convertPurchaseOrderToOrder,
} from "./b2b.mjs";
import {
  createVendor, approveVendor, createVendorOffer, activateVendorOffer,
  splitOrderByVendor, computeVendorCommissions, recordVendorCommissionPaid,
  reconcileVendorCommission,
  createReseller, approveReseller, setResellerPrice, createResellerOrder,
  createAffiliate, approveAffiliate, recordAffiliateClick,
  attributeOrderToAffiliate, computeAffiliateCommission, recordAffiliateCommissionPaid,
  fulfillB2bOrderFromSupplier,
  createGiftOrder, submitGiftOrder, fulfillGiftOrder,
  createPosOrder, fulfillPosOrder, getOrderChannel,
} from "./mv.mjs";
import { computeOrderMargin } from "./analytics.mjs";

const provider = createTestProvider({ webhookSecret: "mv-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const tokenHash = (value) => createHash("sha256").update(value).digest("hex");

async function seedStore(orgId, slug) {
  const seeded = await asOrg((await setupCtx).app, orgId, async (c) => {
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
  return seeded;
}

async function seedPlacedOrder(orgId, store, variantId, quantity, price, sessionHash) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
      [store.id, sessionHash],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
      [variantId, price],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variantId, quantity, price]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variantId, quote.id, quantity, price]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7) RETURNING id",
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variantId, quote.id, quantity, price]);
    return { orderId: order.id, checkoutId: checkout.id };
  });
}

async function payOrder(orgId, orderId) {
  return asOrg((await setupCtx).app, orgId, async (c) => {
    const session = await createPaymentSession(c, orgId, provider, { orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
    return session.providerIntentId;
  });
}

async function settle(orgId, slug) {
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  await asOrg((await setupCtx).app, orgId, async (c) => {
    const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: `mv_${slug}` });
    await importSettlementBatch(c, orgId, batch);
  });
}

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

test("mv drift: 13 tables, RLS forced, 29 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'mv_%' ORDER BY table_name`,
    );
    assert.deepEqual(rows.map((r) => r.table_name), [
      "mv_affiliate_clicks", "mv_affiliate_orders", "mv_affiliates",
      "mv_gift_orders", "mv_gift_recipients", "mv_order_channels",
      "mv_po_fulfilments", "mv_reseller_orders", "mv_reseller_price_lists",
      "mv_resellers", "mv_vendor_commissions", "mv_vendor_offers", "mv_vendors",
    ]);
    const columns = async (table) => {
      const { rows } = await c.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position",
        [table],
      );
      return rows.map((r) => r.column_name);
    };
    assert.deepEqual(await columns("mv_vendors"), ["id", "org_id", "store_id", "name", "email", "commission_bps", "payout_ref", "status", "created_at", "updated_at"]);
    assert.deepEqual(await columns("mv_vendor_offers"), ["id", "org_id", "vendor_id", "variant_id", "cost_minor", "price_minor", "currency", "status", "created_at", "updated_at"]);
    assert.deepEqual(await columns("mv_affiliate_orders"), ["id", "org_id", "affiliate_id", "order_id", "commission_minor", "rate_bps", "status", "created_at", "updated_at"]);
    const { rows: [forced] } = await c.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'mv_%' AND relforcerowsecurity = true",
    );
    assert.equal(forced.n, 13, "every mv table is RLS FORCED");
    const { rows: [total] } = await c.query(
      "SELECT count(*)::int AS n FROM state_transitions WHERE entity LIKE 'mv_%'",
    );
    assert.equal(total.n, 29, "29 machine rows from 0053 (5 vendors + 5 offers + 2 commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders)");
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "353 + 29 (0053 multi-vendor) + 3 (0054 strategy engine) + 5 (0055 ux delight) + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("mv vendors: an offer below cost is refused, one active offer per variant, the split + realised commission", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "mv-vendor");
  const a = variants.a.variant;
  let vendor;
  await asOrg(setupCtx.app, orgId, async (c) => {
    vendor = await createVendor(c, orgId, { storeId: store.id, name: "Vendor One", email: "vendor1@example.test", commissionBps: 1000 });
    assert.equal(vendor.status, "pending");
    await approveVendor(c, orgId, vendor.id);
    const cheap = await createVendorOffer(c, orgId, { vendorId: vendor.id, variantId: variants.b.variant.id, costMinor: 400, priceMinor: 300, currency: "USD" });
    await assert.rejects(activateVendorOffer(c, orgId, cheap.id), (err) => err.code === "mv_offer_below_cost");
    const offer = await createVendorOffer(c, orgId, { vendorId: vendor.id, variantId: a.id, costMinor: 1000, priceMinor: 1999, currency: "USD" });
    const active = await activateVendorOffer(c, orgId, offer.id);
    assert.equal(active.status, "active");
    const { rows: [variant] } = await c.query("SELECT price_minor FROM product_variants WHERE id = $1", [a.id]);
    assert.equal(variant.price_minor, 1999, "the active offer's price is the storefront price");
  });
  await asOrg(setupCtx.app, orgId, async (c) => {
    const vendor2 = await createVendor(c, orgId, { storeId: store.id, name: "Vendor Two", email: "vendor2@example.test", commissionBps: 500 });
    await approveVendor(c, orgId, vendor2.id);
    const offer2 = await createVendorOffer(c, orgId, { vendorId: vendor2.id, variantId: a.id, costMinor: 1000, priceMinor: 1999, currency: "USD" });
    await assert.rejects(activateVendorOffer(c, orgId, offer2.id), (err) => err.code === "23505", "one active offer per variant");
  });
  const { orderId } = await seedPlacedOrder(orgId, store, a.id, 2, 1999, tokenHash("mv-vendor-cart"));
  await asOrg(setupCtx.app, orgId, async (c) => {
    const splits = await splitOrderByVendor(c, orgId, orderId);
    assert.equal(splits.length, 1, "the line splits to the vendor");
    assert.equal(splits[0].revenue_minor, 3998);
    assert.equal(splits[0].cost_minor, 2000);
    assert.equal(splits[0].commission_minor, null, "the commission is unknown until the margin is realised");
    const computed = await computeVendorCommissions(c, orgId, orderId);
    assert.equal(computed.computed.length, 0, "no captured intent yet — nothing computed");
    assert.equal(computed.unknown.length, 1, "the margin is unknown, not guessed");
  });
  await payOrder(orgId, orderId);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const computed = await computeVendorCommissions(c, orgId, orderId);
    assert.equal(computed.computed.length, 0, "no settlement line yet — the PSP fee is unknown");
    assert.equal(computed.unknown.length, 1);
  });
  await settle(orgId, "mv-vendor");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { computed, unknown } = await computeVendorCommissions(c, orgId, orderId);
    assert.equal(unknown.length, 0);
    assert.equal(computed.length, 1);
    const platform = await computeOrderMargin(c, orgId, orderId);
    assert.equal(platform.marginStatus, "complete");
    assert.equal(computed[0].margin_minor, platform.realizedMarginMinor, "the vendor supplies every line, so their realised margin equals the platform's");
    assert.equal(computed[0].commission_minor, Math.floor(computed[0].margin_minor * 0.1), "10% of the realised margin");
    const paid = await recordVendorCommissionPaid(c, orgId, computed[0].id);
    assert.equal(paid.status, "paid");
    const { rows: [batch] } = await c.query("SELECT id FROM settlement_batches WHERE org_id = $1 LIMIT 1", [orgId]);
    const reconciled = await reconcileVendorCommission(c, orgId, { commissionId: computed[0].id, settlementBatchId: batch.id });
    assert.equal(reconciled.settlement_batch_id, batch.id, "the batch holds a capture line for this order");
  });
});

test("mv resellers: MOQ enforced, reseller prices, the order is tracked per reseller", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "mv-reseller");
  const a = variants.a.variant;
  await asOrg(setupCtx.app, orgId, async (c) => {
    const reseller = await createReseller(c, orgId, { storeId: store.id, name: "Reseller One", email: "reseller1@example.test" });
    assert.equal(reseller.status, "pending");
    assert.ok(reseller.customer_id, "the reseller is a customer of the platform");
    await approveReseller(c, orgId, reseller.id);
    await assert.rejects(
      setResellerPrice(c, orgId, { resellerId: reseller.id, variantId: a.id, priceMinor: 900, moq: 5 }),
      (err) => err.code === "mv_reseller_price_below_floor",
      "900 is below the floor of 1000",
    );
    await setResellerPrice(c, orgId, { resellerId: reseller.id, variantId: a.id, priceMinor: 1400, moq: 5 });
    await assert.rejects(
      createResellerOrder(c, orgId, { resellerId: reseller.id, storeId: store.id, lines: [{ variantId: a.id, quantity: 3 }] }),
      (err) => err.code === "mv_reseller_below_moq",
    );
    const order = await createResellerOrder(c, orgId, { resellerId: reseller.id, storeId: store.id, lines: [{ variantId: a.id, quantity: 5 }] });
    assert.equal(order.totalMinor, 7000, "5 × the reseller price 1400");
    const { rows: [linked] } = await c.query("SELECT * FROM mv_reseller_orders WHERE order_id = $1", [order.orderId]);
    assert.equal(linked.reseller_id, reseller.id);
    const { rows: [dbOrder] } = await c.query("SELECT customer_id FROM merchant_orders WHERE id = $1", [order.orderId]);
    assert.equal(dbOrder.customer_id, reseller.customer_id, "the order belongs to the reseller's customer row");
    const channel = await getOrderChannel(c, orgId, order.orderId);
    assert.equal(channel.channel, "web");
    assert.equal(channel.source, "reseller:reseller1@example.test");
  });
});

test("mv affiliates: first-touch wins, the commission is the realised margin times the rate", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "mv-affiliate");
  const a = variants.a.variant;
  const sessionHash = tokenHash("mv-affiliate-cart");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const first = await createAffiliate(c, orgId, { storeId: store.id, name: "Affiliate One", email: "aff1@example.test", code: "aff-one", commissionBps: 500 });
    const second = await createAffiliate(c, orgId, { storeId: store.id, name: "Affiliate Two", email: "aff2@example.test", code: "aff-two", commissionBps: 800 });
    await approveAffiliate(c, orgId, first.id);
    await approveAffiliate(c, orgId, second.id);
    const clicked = await recordAffiliateClick(c, orgId, { code: "aff-one", sessionTokenHash: sessionHash });
    assert.equal(clicked.recorded, true);
    const later = await recordAffiliateClick(c, orgId, { code: "aff-two", sessionTokenHash: sessionHash });
    assert.equal(later.recorded, false, "first-touch: the second code for the same session is ignored");
  });
  const { orderId } = await seedPlacedOrder(orgId, store, a.id, 1, 1999, sessionHash);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const attributed = await attributeOrderToAffiliate(c, orgId, { orderId, sessionTokenHash: sessionHash });
    assert.ok(attributed, "the order is attributed at order time");
    assert.equal(attributed.commission_minor, null, "the commission is unknown until the margin is realised");
    const unknown = await computeAffiliateCommission(c, orgId, orderId);
    assert.equal(unknown.unknown, true, "no captured intent yet");
  });
  await payOrder(orgId, orderId);
  await settle(orgId, "mv-affiliate");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const margin = await computeOrderMargin(c, orgId, orderId);
    assert.equal(margin.marginStatus, "complete");
    const computed = await computeAffiliateCommission(c, orgId, orderId);
    assert.equal(computed.commission_minor, Math.floor(margin.realizedMarginMinor * 0.05), "5% of the realised margin");
    const paid = await recordAffiliateCommissionPaid(c, orgId, computed.id);
    assert.equal(paid.status, "paid");
  });
});

test("mv wholesale dropshipping: an approved PO is fulfilled direct from the supplier", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "mv-dropship");
  const a = variants.a.variant;
  const supplierId = variants.a.supplier.id;
  await asOrg(setupCtx.app, orgId, async (c) => {
    // The seed supplier already holds the primary offer for A (cost 1000,
    // sku TEST-TEE-001-S, in the test adapter's catalog); verify its
    // create_order capability directly.
    await c.query(
      "INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox')",
      [orgId, supplierId],
    );
    const company = await createCompany(c, orgId, store.id, { name: "Dropship Co", tier: "gold", creditLimitMinor: 100000, paymentTerms: "net-30", billingAddress: { country: "US" } });
    await approveCompany(c, orgId, company.id);
    const rfq = await createRfq(c, orgId, store.id, company.id, { items: [{ variantId: a.id, quantity: 2 }] });
    await submitRfq(c, orgId, rfq.id);
    const quotation = await createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10) });
    await sendQuotation(c, orgId, quotation.id);
    await acceptQuotation(c, orgId, quotation.id);
    const po = await createPurchaseOrder(c, orgId, { quotationId: quotation.id, companyId: company.id, storeId: store.id });
    await submitPurchaseOrder(c, orgId, po.id);
    await approvePurchaseOrder(c, orgId, po.id);
    const converted = await convertPurchaseOrderToOrder(c, orgId, po.id);
    assert.equal(converted.orderNumber.startsWith("ORD-"), true);
    const unqualified = await registerSupplier(c, orgId, { name: "Unverified Supplier", adapter: "test" });
    await assert.rejects(
      fulfillB2bOrderFromSupplier(c, orgId, { poId: po.id, supplierId: unqualified.id }),
      (err) => err.code === "capability_not_verified",
      "no verified create_order capability, no supplier order",
    );
    const fulfilled = await fulfillB2bOrderFromSupplier(c, orgId, { poId: po.id, supplierId });
    assert.equal(fulfilled.trackingRef, "TEST-ORD-0001");
    const { rows: [purchase] } = await c.query("SELECT * FROM supplier_purchases WHERE id = $1", [fulfilled.supplierPurchaseId]);
    assert.equal(purchase.status, "placed");
    assert.equal(purchase.supplier_order_ref, "TEST-ORD-0001");
    assert.equal(purchase.cost_minor, 2000, "2 × the supplier cost 1000");
    const { rows: [link] } = await c.query("SELECT * FROM mv_po_fulfilments WHERE po_id = $1", [po.id]);
    assert.equal(link.tracking_ref, "TEST-ORD-0001");
    assert.equal(link.status, "pending");
  });
});

test("mv corporate gifting: one bulk order, one fulfilment per recipient, one invoice", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "mv-gift");
  const a = variants.a.variant;
  await asOrg(setupCtx.app, orgId, async (c) => {
    const company = await createCompany(c, orgId, store.id, { name: "Gift Co", tier: "gold", creditLimitMinor: 100000, paymentTerms: "net-30", billingAddress: { country: "US" } });
    await approveCompany(c, orgId, company.id);
    const gift = await createGiftOrder(c, orgId, {
      storeId: store.id, companyId: company.id, message: "Thank you!",
      recipients: [
        { name: "Alice", email: "alice@example.test", address: { city: "Surat" }, lines: [{ variantId: a.id, quantity: 1 }] },
        { name: "Bob", email: "bob@example.test", address: { city: "Rajkot" }, lines: [{ variantId: a.id, quantity: 1 }] },
      ],
    });
    assert.equal(gift.status, "draft");
    await submitGiftOrder(c, orgId, gift.id);
    const fulfilled = await fulfillGiftOrder(c, orgId, gift.id);
    assert.equal(fulfilled.status, "fulfilled");
    const { rows: [order] } = await c.query("SELECT total_minor, customer_id FROM merchant_orders WHERE id = $1", [fulfilled.orderId]);
    assert.equal(order.total_minor, 3998, "2 × the company price 1999");
    assert.equal(order.customer_id, null, "a B2B-style order: no D2C customer row");
    const { rows: recipients } = await c.query("SELECT * FROM mv_gift_recipients WHERE gift_order_id = $1 ORDER BY name", [gift.id]);
    assert.equal(recipients.length, 2);
    assert.ok(recipients.every((r) => r.fulfilment_id !== null), "one fulfilment per recipient");
    const { rows: [invoice] } = await c.query("SELECT * FROM invoices WHERE id = $1", [fulfilled.invoiceId]);
    assert.equal(invoice.total_minor, 3998, "one invoice for the company");
    assert.equal(invoice.order_id, fulfilled.orderId);
  });
});

test("mv omnichannel: a POS order reserves shared stock, a second channel cannot sell it twice", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, variants } = await seedStore(orgId, "mv-pos");
  const a = variants.a.variant;
  await asOrg(setupCtx.app, orgId, async (c) => {
    const pos = await createPosOrder(c, orgId, { storeId: store.id, lines: [{ variantId: a.id, quantity: 2 }] });
    assert.equal(pos.totalMinor, 3998);
    const channel = await getOrderChannel(c, orgId, pos.orderId);
    assert.equal(channel.channel, "pos");
    assert.equal(channel.source, "owner");
    const { rows: [stock] } = await c.query("SELECT available_quantity, reserved_quantity FROM inventory_records WHERE variant_id = $1", [a.id]);
    assert.equal(stock.available_quantity, 100);
    assert.equal(stock.reserved_quantity, 2, "the reservation counts against the shared stock");
    await assert.rejects(
      createPosOrder(c, orgId, { storeId: store.id, lines: [{ variantId: a.id, quantity: 99 }] }),
      (err) => err.code === "mv_stock_unavailable",
      "100 − 2 reserved = 98 available, 99 refused",
    );
    const fulfilled = await fulfillPosOrder(c, orgId, pos.orderId);
    assert.equal(fulfilled.status, "fulfilled");
    const { rows: [released] } = await c.query("SELECT reserved_quantity FROM inventory_records WHERE variant_id = $1", [a.id]);
    assert.equal(released.reserved_quantity, 0, "the reservation is released at fulfilment");
  });
});
