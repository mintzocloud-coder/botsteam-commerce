import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { priceCheckout } from "./pricing.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import {
  createCompany,
  approveCompany,
  rejectCompany,
  suspendCompany,
  addCompanyContact,
  createPriceList,
  activatePriceList,
  setPriceListItem,
  getCompanyPrice,
  getEffectiveMoq,
  createRfq,
  submitRfq,
  createQuotation,
  sendQuotation,
  acceptQuotation,
  createPurchaseOrder,
  submitPurchaseOrder,
  approvePurchaseOrder,
  convertPurchaseOrderToOrder,
  getCompanyOutstanding,
  createSalesAgent,
  assignAgentToCompany,
  logAgentActivity,
  recordCommission,
} from "./b2b.mjs";

// Real-Postgres tests for the Commerce Models B2B wholesale core:
// company accounts + approval workflows, customer-specific
// pricing, MOQ enforcement, RFQ → quotation → purchase order
// with payment terms (overdue + credit-limit gates), wholesale
// fulfilment through the single order book, and sales-agent
// commissions from realised margin only.

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function seedStore(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    return { brand, store };
  });
}

async function seedProduct(orgId, storeId, brandId, slug, { price = 1999, cost = 1000, moq = 1, minPrice = null } = {}) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status, min_price_minor) VALUES ($1, $2, $3, 'USD', 'active', $4) RETURNING id",
      [product.id, `${slug}-SKU`, price, minPrice],
    );
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, `${slug}-SUP`, `${slug} Supply`]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, moq, is_primary) VALUES ($1, $2, $3, 'USD', $4, true)", [variant.id, sp.id, cost, moq]);
    await c.query("INSERT INTO supplier_capabilities (org_id, supplier_id, capability, status) VALUES ($1, $2, 'create_order', 'verified_sandbox')", [orgId, supplier.id]);
    return { product, variant, supplier };
  });
}

async function seedCompany(orgId, storeId, slug, { creditLimitMinor = 1000000, paymentTerms = "net-30", tier = null } = {}) {
  const company = await runAsOrg(orgId, async (c) => createCompany(c, orgId, storeId, { name: `${slug} Trading Co`, tier, creditLimitMinor, paymentTerms }));
  await runAsOrg(orgId, async (c) => approveCompany(c, orgId, company.id));
  return company;
}

test("b2b: migration 0051 creates the eleven tables with RLS forced + 29 new machine rows (state total 841)", { skip: !hasDb && skipReason }, async () => {
  const tables = ["b2b_companies", "b2b_company_contacts", "b2b_price_lists", "b2b_price_list_items", "b2b_rfqs", "b2b_quotations", "b2b_purchase_orders", "b2b_sales_agents", "b2b_agent_companies", "b2b_agent_activities", "b2b_commissions"];
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [tables],
  );
  assert.equal(rows.length, 11, "all eleven tables must exist");
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.b2b_companies, "id,org_id,store_id,name,tax_id,tier,billing_address,credit_limit_minor,payment_terms,status,created_at,updated_at");
  assert.equal(byTable.b2b_purchase_orders, "id,org_id,store_id,company_id,quotation_id,po_number,status,payment_terms,due_date,total_minor,lines,order_id,created_at,updated_at");
  for (const table of tables) {
    const { rows: rls } = await ctx.app.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1", [table]);
    assert.equal(rls[0].relrowsecurity, true, `${table} RLS enabled`);
    assert.equal(rls[0].relforcerowsecurity, true, `${table} RLS forced`);
  }
  const { rows: machine } = await ctx.owner.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity LIKE 'b2b_%' GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(machine.map((r) => [r.entity, r.n]), [["b2b2c_channels", 4], ["b2b2c_orders", 5], ["b2b_collections", 6], ["b2b_companies", 5], ["b2b_contracts", 6], ["b2b_edi_documents", 8], ["b2b_price_lists", 4], ["b2b_proforma_invoices", 3], ["b2b_purchase_orders", 7], ["b2b_quotations", 6], ["b2b_rfqs", 7]]);
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "306 + 29 (0051 B2B core) = 335 + 18 (0052 D2C extensions) + 29 (0053 multi-vendor) + 3 (0054 strategy engine) + 5 (0055 ux delight) + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub) + 10 (0060 notifications) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) = 755 + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("b2b: company approval workflow + contacts + suspension", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "b2b-co");
  const pending = await runAsOrg(orgId, async (c) => createCompany(c, orgId, store.id, { name: "Pending Traders", creditLimitMinor: 50000 }));
  assert.equal(pending.status, "pending");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, pending.id, { items: [] })),
    (err) => err.code === "b2b_company_not_active",
    "a pending company cannot raise an RFQ",
  );
  const contact = await runAsOrg(orgId, async (c) => addCompanyContact(c, orgId, pending.id, { name: "Priya", email: "priya@pending.example.test", isPrimary: true }));
  assert.equal(contact.is_primary, true);
  const active = await runAsOrg(orgId, async (c) => approveCompany(c, orgId, pending.id));
  assert.equal(active.status, "active");
  const suspended = await runAsOrg(orgId, async (c) => suspendCompany(c, orgId, pending.id));
  assert.equal(suspended.status, "suspended");
  const back = await runAsOrg(orgId, async (c) => approveCompany(c, orgId, pending.id));
  assert.equal(back.status, "active");
  const rejected = await runAsOrg(orgId, async (c) => createCompany(c, orgId, store.id, { name: "Rejected Traders" }));
  const out = await runAsOrg(orgId, async (c) => rejectCompany(c, orgId, rejected.id));
  assert.equal(out.status, "rejected");
  await assert.rejects(
    runAsOrg(orgId, async (c) => approveCompany(c, orgId, rejected.id)),
    (err) => /cannot move from rejected to active/.test(err.message),
    "a rejected company cannot be approved",
  );
});

test("b2b: company price lists override the store price, the tier list is the fallback, and the floor is enforced", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "b2b-price");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "b2b-price", { price: 1999, cost: 1000, minPrice: 1500 });
  const company = await seedCompany(orgId, store.id, "b2b-price", { tier: "gold" });
  const storePrice = await runAsOrg(orgId, async (c) => getCompanyPrice(c, orgId, store.id, company.id, variant.id));
  assert.equal(storePrice.priceMinor, 1999);
  assert.equal(storePrice.source, "store_price");
  const tierList = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, store.id, { tier: "gold", name: "Gold tier" }));
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, tierList.id, { variantId: variant.id, priceMinor: 1800, moq: 5 }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, tierList.id));
  const tierPrice = await runAsOrg(orgId, async (c) => getCompanyPrice(c, orgId, store.id, company.id, variant.id));
  assert.equal(tierPrice.priceMinor, 1800);
  assert.equal(tierPrice.source, "tier_list");
  const companyList = await runAsOrg(orgId, async (c) => createPriceList(c, orgId, store.id, { companyId: company.id, name: "Acme list" }));
  await assert.rejects(
    runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, companyList.id, { variantId: variant.id, priceMinor: 1400 })),
    (err) => err.code === "b2b_price_below_floor",
    "a list price below the variant minimum (1500) is refused",
  );
  await runAsOrg(orgId, async (c) => setPriceListItem(c, orgId, companyList.id, { variantId: variant.id, priceMinor: 1600, moq: 10 }));
  await runAsOrg(orgId, async (c) => activatePriceList(c, orgId, companyList.id));
  const companyPrice = await runAsOrg(orgId, async (c) => getCompanyPrice(c, orgId, store.id, company.id, variant.id));
  assert.equal(companyPrice.priceMinor, 1600);
  assert.equal(companyPrice.source, "company_list");
  const moq = await runAsOrg(orgId, async (c) => getEffectiveMoq(c, orgId, company.id, variant.id));
  assert.equal(moq, 10, "the company's list MOQ (10) beats the supplier MOQ (1)");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createPriceList(c, orgId, store.id, { companyId: company.id, tier: "gold", name: "Both" })),
    (err) => err.code === "invalid_price_list_scope",
    "a list is for one company or one tier, never both",
  );
});

test("b2b: RFQ → quotation → purchase order → order, with MOQ enforced and the quote naming its price source", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "b2b-flow");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "b2b-flow", { price: 1999, cost: 1000, moq: 5 });
  const company = await seedCompany(orgId, store.id, "b2b-flow");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 2 }] })),
    (err) => err.code === "b2b_below_moq",
    "2 is below the supplier MOQ of 5",
  );
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 10 }] }));
  assert.equal(rfq.status, "draft");
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const validUntil = new Date(Date.now() + 7 * 86400e3).toISOString().slice(0, 10);
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil }));
  assert.equal(quote.status, "draft");
  assert.equal(Number(quote.total_minor), 19990, "10 × the store price 1999");
  assert.equal(quote.lines[0].landedCostMinor, 1000);
  assert.equal(quote.lines[0].priceSource, "store_price", "the quote names which list applied");
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  const accepted = await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  assert.equal(accepted.status, "accepted");
  const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId: store.id }));
  assert.match(po.po_number, /^PO-\d{6}$/);
  assert.equal(po.payment_terms, "net-30", "the company's terms carry onto the PO");
  assert.equal(Number(po.total_minor), 19990);
  await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
  const approved = await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po.id));
  assert.equal(approved.status, "approved");
  assert.ok(approved.due_date, "approval sets the due date from the payment terms");
  const { orderId, orderNumber } = await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po.id));
  assert.match(orderNumber, /^ORD-\d{6}$/);
  const { rows: [order] } = await runAsOrg(orgId, async (c) => c.query("SELECT * FROM merchant_orders WHERE id = $1", [orderId]));
  assert.equal(order.status, "placed");
  assert.equal(order.total_minor, 19990, "the order total comes from the lines");
  assert.equal(order.customer_id, null, "no D2C customer row is created for a company");
  const { rows: [converted] } = await runAsOrg(orgId, async (c) => c.query("SELECT status, order_id FROM b2b_purchase_orders WHERE id = $1", [po.id]));
  assert.equal(converted.status, "fulfilled");
  assert.equal(converted.order_id, orderId);
  // No D2C customer was created for the company.
  const { rows: [customers] } = await runAsOrg(orgId, async (c) => c.query("SELECT COUNT(*)::int AS n FROM customers WHERE email LIKE '%b2b-flow%'", []));
  assert.equal(customers.n, 0);
});

test("b2b: an overdue PO blocks a new approval, and the credit limit binds", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "b2b-credit");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "b2b-credit", { price: 1000, cost: 500 });
  const company = await seedCompany(orgId, store.id, "b2b-credit", { creditLimitMinor: 15000, paymentTerms: "net-15" });
  async function makePo(quantity) {
    const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity }] }));
    await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
    const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 7 * 86400e3).toISOString().slice(0, 10) }));
    await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
    await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
    const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId: store.id }));
    await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
    return po;
  }
  const po1 = await makePo(10); // 10,000 of a 15,000 limit
  await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po1.id));
  const po2 = await makePo(10); // another 10,000 would take outstanding to 20,000
  await assert.rejects(
    runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po2.id)),
    (err) => err.code === "b2b_credit_limit_exceeded",
    "10,000 outstanding + 10,000 new exceeds the 15,000 limit",
  );
  // Back-date po1's due date past today with an unpaid order behind
  // it: the overdue gate, not just the limit, must fire.
  await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po1.id));
  await runAsOrg(orgId, async (c) => c.query("UPDATE b2b_purchase_orders SET due_date = CURRENT_DATE - interval '1 day' WHERE id = $1", [po1.id]));
  const outstanding = await runAsOrg(orgId, async (c) => getCompanyOutstanding(c, orgId, company.id));
  assert.equal(outstanding.overdue.length, 1);
  assert.equal(outstanding.overdue[0].poNumber, po1.po_number);
  await assert.rejects(
    runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po2.id)),
    (err) => err.code === "b2b_company_overdue",
    "the overdue PO blocks the new approval before the limit is even checked",
  );
});

test("b2b: sales-agent commission comes from realised margin, never from revenue, and only for a company the agent owns", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "b2b-agent");
  const { variant } = await seedProduct(orgId, store.id, brand.id, "b2b-agent", { price: 1999, cost: 1000 });
  const company = await seedCompany(orgId, store.id, "b2b-agent");
  const agent = await runAsOrg(orgId, async (c) => createSalesAgent(c, orgId, { name: "Arjun", email: "arjun@b2b-agent.example.test" }));
  const stranger = await runAsOrg(orgId, async (c) => createSalesAgent(c, orgId, { name: "Meera", email: "meera@b2b-agent.example.test" }));
  await runAsOrg(orgId, async (c) => assignAgentToCompany(c, orgId, agent.id, company.id));
  await runAsOrg(orgId, async (c) => logAgentActivity(c, orgId, agent.id, company.id, { kind: "call", notes: "Intro call, 10 units discussed" }));
  const rfq = await runAsOrg(orgId, async (c) => createRfq(c, orgId, store.id, company.id, { items: [{ variantId: variant.id, quantity: 10 }] }));
  await runAsOrg(orgId, async (c) => submitRfq(c, orgId, rfq.id));
  const quote = await runAsOrg(orgId, async (c) => createQuotation(c, orgId, rfq.id, { validUntil: new Date(Date.now() + 7 * 86400e3).toISOString().slice(0, 10) }));
  await runAsOrg(orgId, async (c) => sendQuotation(c, orgId, quote.id));
  await runAsOrg(orgId, async (c) => acceptQuotation(c, orgId, quote.id));
  const po = await runAsOrg(orgId, async (c) => createPurchaseOrder(c, orgId, { quotationId: quote.id, companyId: company.id, storeId: store.id }));
  await runAsOrg(orgId, async (c) => submitPurchaseOrder(c, orgId, po.id));
  await runAsOrg(orgId, async (c) => approvePurchaseOrder(c, orgId, po.id));
  const { orderId } = await runAsOrg(orgId, async (c) => convertPurchaseOrderToOrder(c, orgId, po.id));
  // The margin is unknown until the order is paid + settled.
  await assert.rejects(
    runAsOrg(orgId, async (c) => recordCommission(c, orgId, { agentId: agent.id, orderId, rateBps: 1000 })),
    (err) => err.code === "b2b_margin_unknown",
    "no captured intent yet — the margin is partial, so no commission",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => recordCommission(c, orgId, { agentId: stranger.id, orderId, rateBps: 1000 })),
    (err) => err.code === "b2b_agent_not_owner",
    "the stranger does not own this company",
  );
  // Pay the order through the test PSP and settle it.
  const provider = createTestProvider({ webhookSecret: "b2b-agent-secret" });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId, buyer: { email: "buyer@b2b-agent.example.test", name: "B2B Buyer" } });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  await runAsOrg(orgId, async (c) => {
    const batch = await provider.simulateSettlementBatch(c, { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString(), currency: "USD", batchId: "test_b2b_agent" });
    await importSettlementBatch(c, orgId, batch);
  });
  const margin = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, orderId));
  assert.equal(margin.marginStatus, "complete");
  // Revenue 19,990 − supplier cost 10,000 − freight 0 − tax 0 −
  // PSP fees 0 = 9,990 realised margin; 10% of that is 999.
  assert.equal(margin.realizedMarginMinor, 9990);
  const commission = await runAsOrg(orgId, async (c) => recordCommission(c, orgId, { agentId: agent.id, orderId, rateBps: 1000 }));
  assert.equal(Number(commission.commission_minor), 999);
  assert.equal(Number(commission.margin_minor), 9990);
  assert.equal(commission.status, "pending");
});
