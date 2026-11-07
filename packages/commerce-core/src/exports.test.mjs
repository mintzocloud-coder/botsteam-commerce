import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import { createCustomReport, listCustomReports, getCustomReport, deleteCustomReport, pivotRows, exportReport, renderCsv, renderXlsx, renderPdf } from "./exports.mjs";
import { getAiDashboard } from "./ai-dashboard.mjs";
import { createAgent, createOpportunity, createActionPlan, transitionPlan, executePlan, setPolicy } from "./ai-manager.mjs";
import { createAiJob, transitionAiJob } from "../../ai/src/index.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

// Real-Postgres tests for P5-10 (custom reports, pivots, safe
// exports in CSV/JSON/XLSX/PDF) and P5-11 (the AI cost/execution
// dashboard). Exports re-run the base report live, so a saved
// report can never go stale; a value with no record is unknown,
// never zero.
// Every number comes from a real record; a value with no record is
// unknown, never zero. Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
const provider = createTestProvider({ webhookSecret: "reports-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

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

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

function windowAroundNow() {
  return { from: new Date(Date.now() - 3600e3).toISOString(), to: new Date(Date.now() + 3600e3).toISOString() };
}

async function seedPlacedOrder(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`],
  );
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
  );
  const { rows: [variant] } = await client.query(
    "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
    [product.id, `${slug}-SKU`],
  );
  const { rows: [quote] } = await client.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id",
    [variant.id],
  );
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`${slug}-cart`)],
  );
  await client.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 2, 1999, 'USD')", [cart.id, variant.id]);
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  await client.query(
    "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
    [checkout.id, variant.id, quote.id],
  );
  await client.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
  await client.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
  const quotePriced = await priceCheckout(client, { checkoutId: checkout.id, country: "US" });
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [orgId, "buyer@example.test", "Test Buyer"],
  );
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
    [store.id, checkout.id, orderNumber, customer.id, quotePriced.freightMinor, quotePriced.taxMinor, quotePriced.discountMinor, quotePriced.id],
  );
  await client.query(
    "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 2, 1999, 'USD')",
    [order.id, variant.id, quote.id],
  );
  return { orderId: order.id, orderNumber, variantId: variant.id, storeId: store.id, customerId: customer.id, totalMinor: quotePriced.totalMinor };
}

async function seedPaidOrder(orgId, slug, { withOffer = false, withSettlement = false } = {}) {
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedPlacedOrder(c, orgId, slug); });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  if (withOffer) {
    await runAsOrg(orgId, async (c) => {
      const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Test Supplier', 'test') RETURNING id", [orgId]);
      const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [supplier.id]);
      await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [seeded.variantId, sp.id]);
      seeded.supplierId = supplier.id;
    });
  }
  if (withSettlement) {
    const { from, to } = windowAroundNow();
    await runAsOrg(orgId, async (c) => {
      const batch = await provider.simulateSettlementBatch(c, { from, to, currency: "USD", batchId: `test_reports_${slug}` });
      await importSettlementBatch(c, orgId, batch);
    });
  }
  return { ...seeded, providerIntentId: session.providerIntentId };
}


test("p5-10: a saved custom report selects columns and re-runs live", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => { await seedPaidOrder(orgId, "exp-paid", { withOffer: true }); });
  let saved;
  await runAsOrg(orgId, async (c) => {
    saved = await createCustomReport(c, orgId, { name: "Top products", kind: "products", config: { columns: ["product", "units", "revenue_minor"] } });
    assert.equal(saved.name, "Top products");
    assert.equal(saved.kind, "products");
    const listed = await listCustomReports(c, orgId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, saved.id);
  });
  // The export applies the saved column list — and only that list.
  const out = await runAsOrg(orgId, async (c) => exportReport(c, orgId, { kind: "products", ...windowAroundNow(), currency: "USD", format: "json", customReportId: saved.id }));
  assert.equal(out.rowCount, 1);
  assert.deepEqual(out.manifest.columns, ["product", "units", "revenue_minor"]);
  const parsed = JSON.parse(out.bytes.toString("utf8"));
  assert.equal(parsed.rows[0].units, 2);
  assert.equal(parsed.rows[0].revenue_minor, 3998);
  assert.equal("contribution_minor" in parsed.rows[0], false);
  // A kind mismatch is refused, not silently reinterpreted.
  await assert.rejects(
    runAsOrg(orgId, async (c) => exportReport(c, orgId, { kind: "finance", ...windowAroundNow(), currency: "USD", format: "csv", customReportId: saved.id })),
    /not finance/,
  );
  await runAsOrg(orgId, async (c) => {
    await deleteCustomReport(c, orgId, saved.id);
    assert.equal((await listCustomReports(c, orgId)).length, 0);
  });
});

test("p5-10: CSV quotes commas and quotes; a pivot sums and never invents a cell", { skip: !hasDb && skipReason }, async () => {
  const csv = renderCsv(["name", "note"], [{ name: 'A, "quoted"', note: "plain" }, { name: "B", note: null }]);
  assert.equal(csv, 'name,note\r\n"A, ""quoted""",plain\r\nB,\r\n');
  const pivoted = pivotRows(
    [{ supplier: "S1", status: "shipped", units: 2 }, { supplier: "S1", status: "pending", units: 1 }, { supplier: "S2", status: "shipped", units: 3 }],
    { rowKey: "supplier", colKey: "status", valueKey: "units" },
  );
  assert.deepEqual(pivoted.rowHeaders, ["S1", "S2"]);
  assert.deepEqual(pivoted.colHeaders, ["pending", "shipped"]);
  // S2/pending never happened: null, not zero.
  assert.deepEqual(pivoted.matrix, [[1, 2], [null, 3]]);
});

test("p5-10: the XLSX is a real workbook — unzip it and read the sheet back", { skip: !hasDb && skipReason }, async () => {
  const { inflateSync } = await import("node:zlib");
  const buf = renderXlsx(["product", "units"], [{ product: "Widget", units: 2 }]);
  assert.equal(buf.subarray(0, 2).toString("ascii"), "PK");
  // Walk the zip's local headers and check the sheet part parses.
  let offset = 0;
  const parts = {};
  while (buf.readUInt32LE(offset) === 0x04034b50) {
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const size = buf.readUInt32LE(offset + 18);
    const name = buf.toString("utf8", offset + 30, offset + 30 + nameLen);
    parts[name] = buf.subarray(offset + 30 + nameLen + extraLen, offset + 30 + nameLen + extraLen + size);
    offset += 30 + nameLen + extraLen + size;
  }
  assert.ok(parts["xl/worksheets/sheet1.xml"]);
  const sheet = parts["xl/worksheets/sheet1.xml"].toString("utf8");
  assert.match(sheet, /Widget/);
  assert.match(sheet, /<v>2<\/v>/);
  assert.match(parts["[Content_Types].xml"].toString("utf8"), /spreadsheetml/);
  void inflateSync;
});

test("p5-10: the PDF starts %PDF, carries the rows as readable text, and the export manifest matches the bytes", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => { await seedPaidOrder(orgId, "exp-pdf", { withOffer: true }); });
  const out = await runAsOrg(orgId, async (c) => exportReport(c, orgId, { kind: "products", ...windowAroundNow(), currency: "USD", format: "pdf" }));
  assert.equal(out.bytes.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.match(out.bytes.toString("utf8"), /exp-pdf Widget/);
  assert.match(out.bytes.toString("utf8"), /3998/);
  const { createHash } = await import("node:crypto");
  assert.equal(out.sha256, createHash("sha256").update(out.bytes).digest("hex"));
  assert.equal(out.manifest.rowCount, 1);
  assert.equal(out.contentType, "application/pdf");
});

test("p5-10: no export carries buyer PII — the reports have no email column to leak", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => { await seedPaidOrder(orgId, "exp-pii", { withOffer: true }); });
  for (const kind of ["funnel", "products", "finance", "cohorts", "quality", "ai"]) {
    const out = await runAsOrg(orgId, async (c) => exportReport(c, orgId, { kind, ...windowAroundNow(), currency: "USD", format: "csv" }));
    assert.equal(out.bytes.toString("utf8").includes("buyer@example.test"), false, `${kind} leaked the buyer email`);
  }
});

test("p5-11: the AI dashboard counts executions and costs — unknown cost is unknown, never zero", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "exp-ai", "exp-ai Org"]);
    await createAgent(c, orgId, { department: "pricing_manager", model: "test" });
    await setPolicy(c, orgId, { authorityMode: "supervised_autonomy" });
    const opportunity = await createOpportunity(c, orgId, { source: "manual", title: "Reprice the widget", scores: { expected_value_minor: 5000 } });
    const plan = await createActionPlan(c, orgId, { opportunityId: opportunity.id, steps: [{ kind: "create_alert", payload: { trigger: "ai_plan", message: "watch the price" } }] });
    await transitionPlan(c, orgId, plan.id, "approved");
    await executePlan(c, orgId, { planId: plan.id });
    // One AI job with a recorded cost, one without.
    const withCost = await createAiJob(c, orgId, { kind: "text", provider: "test", input: { prompt: "hi" } });
    await c.query("UPDATE ai_jobs SET cost_minor = 250 WHERE id = $1", [withCost.id]);
    await createAiJob(c, orgId, { kind: "text", provider: "test", input: { prompt: "hi" } });
  });
  const dashboard = await runAsOrg(orgId, async (c) => getAiDashboard(c, orgId, {}));
  assert.equal(dashboard.executions.total, 1);
  assert.equal(dashboard.executions.byStep[0].state, "succeeded");
  assert.equal(dashboard.cost.knownCostMinor, 250);
  assert.equal(dashboard.cost.unknownCostJobs, 1);
  assert.match(dashboard.cost.note, /no recorded cost/);
  assert.equal(dashboard.forecastsVsActual.length, 1);
  assert.equal(dashboard.forecastsVsActual[0].forecastMinor, 5000);
  assert.equal(dashboard.forecastsVsActual[0].actualMinor, null);
  assert.equal(dashboard.experiments.status, "not_built");
  assert.equal(dashboard.traces[0].opportunityTitle, "Reprice the widget");
});
