// §63 closure suite — Wave 0067 (FINAL), Builder D.
//
// One test per §63 item (Blueprint v2.0 §63), except #7 (the B2B
// chain — Builder C owns acceptance-63-b2b.test.mjs) and #5 (the
// §40/§5 acceptance surface, already proven by
// acceptance.test.mjs and recorded in acceptance-63.mjs, not
// re-proven here). Every test runs against real Postgres and
// asserts real state transitions, exact counts, or real rows —
// never a mocked engine. The admin status map in
// acceptance-63.mjs is updated from these results.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67d node --test packages/commerce-core/src/acceptance-63.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout, hashQuoteInput } from "./pricing.mjs";
import { registerSupplier, walkCapability } from "./supplier-capabilities.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { issueRefund } from "./refunds.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import {
  walkMachine, setPolicy, getActivePolicy, createOpportunity, transitionOpportunity,
  createActionPlan, transitionPlan, executePlan,
} from "./ai-manager.mjs";
import { checkMarginFloor } from "./ai-budgets.mjs";
import { recordDecision, listDecisions, setDecisionOutcome } from "./ai-decisions.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import { reconcileDay } from "./ai-truth.mjs";
import {
  createCompetitor, recordCompetitorPrice, acknowledgePriceEvent, gradeRadarPrediction,
} from "./p1.mjs";
import { importSettlementBatch } from "./settlements.mjs";
import {
  exportCatalog, createImportJob, validateImportJob, commitImportJob,
} from "./imports.mjs";
import { parseSpreadsheet } from "./spreadsheet.mjs";
import { renderXlsxWorkbook } from "./exports.mjs";
import {
  proposeSubstitute, acceptSubstitute, rejectSubstitute, applySubstitute, fulfillSubstitute,
} from "./substitutes.mjs";
import { createHubCampaign } from "./ads-hub.mjs";
import { getOrSeedDutyRates, setDutyRate, estimateDuty } from "./cx-duty.mjs";
import {
  createReturnRequest, approveReturn, receiveReturn, completeReturn,
} from "./cx-returns.mjs";
import { recordPromisesForOrder, recordDelivery } from "./cx-promises.mjs";
import { searchProductsFts } from "./reliability-search.mjs";
import { recordEventSafe } from "./funnel.mjs";
import { relayOutbox } from "./reliability-dlq.mjs";
import { scanOpsAlerts } from "./reliability-ops-alerts.mjs";
import { configureStorePsp, activateStorePsp, listStorePspConfigs } from "./multi-store.mjs";
import { recordCwvMeasurement } from "./seo-cwv.mjs";
import { buildHreflangTags, shell } from "../../../apps/storefront/src/render.mjs";
import { enableLocale, getPublishedTranslation } from "../../../apps/storefront/src/translations.mjs";

let ctx;
const provider = createTestProvider({ webhookSecret: "acceptance-63-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };
const today = new Date().toISOString().slice(0, 10);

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

const runAsOrg = (orgId, fn) => asOrg(ctx.app, orgId, fn);

async function seedStore(orgId, slug, currency = "USD", country = "US") {
  return runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency, country],
    );
    return { brand, store };
  });
}

async function seedRules(orgId, store, country = "US", currency = "USD") {
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, $3, 499, $4) ON CONFLICT DO NOTHING", [orgId, store.id, country, currency]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, $3, 'Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id, country]);
  });
}

// One paid order, 1 x 1999: freight 499, tax 250, total 2748.
// With settle:true the PSP settlement batch is imported too.
async function seedPaidOrder(orgId, slug, { currency = "USD", country = "US", price = 1999, cost = 1000, settle = false } = {}) {
  const { store, brand } = await seedStore(orgId, slug, currency, country);
  await seedRules(orgId, store, country, currency);
  const seeded = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [product.id, `${slug}-SKU`, price, currency],
    );
    const { rows: [quote] } = await c.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, $3, now(), now() + interval '1 hour') RETURNING id",
      [variant.id, price, currency],
    );
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id",
      [store.id, tokenHash(`${slug}-cart`), currency],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, $4)", [cart.id, variant.id, price, currency]);
    const { rows: [checkout] } = await c.query(
      "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id",
      [cart.id, currency],
    );
    await c.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [checkout.id, variant.id, quote.id, price, currency],
    );
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country });
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, `buyer-${slug}@example.test`, "Test Buyer"],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', $4, $5, $6, $7, $8, $9) RETURNING id`,
      [store.id, checkout.id, orderNumber, currency, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, $5)",
      [order.id, variant.id, quote.id, price, currency],
    );
    return { store, brand, variant, product, order, orderNumber, totalMinor: priced.totalMinor };
  });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.order.id, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  let supplier;
  await runAsOrg(orgId, async (c) => {
    const { rows: [s] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `Test Supplier ${slug}`]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'SUP-TEE', 'Test T-Shirt') RETURNING id", [s.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, $3, $4, 5, true)", [seeded.variant.id, sp.id, cost, currency]);
    supplier = s;
  });
  if (settle) {
    const from = new Date(Date.now() - 3600e3).toISOString();
    const to = new Date(Date.now() + 3600e3).toISOString();
    await runAsOrg(orgId, async (c) => {
      const batch = await provider.simulateSettlementBatch(c, { from, to, currency, batchId: `test_acc63_${slug}` });
      await importSettlementBatch(c, orgId, batch);
    });
  }
  const margin = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, seeded.order.id));
  return { ...seeded, brand, supplier, margin, providerIntentId: session.providerIntentId };
}

async function orderStatus(orgId, orderId) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    return row.status;
  });
}

test("acceptance-63-1: 1000-product round-trip — 100 price changes + 20 SEO changes, exact counts", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "acc63-1k");
  const productIds = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query(
      `INSERT INTO products (store_id, slug, name, description, status)
       SELECT $1, 'prod-' || g, 'Product ' || g, 'Description ' || g, 'active' FROM generate_series(1, 1000) g RETURNING id, slug`,
      [store.id],
    );
    await c.query(
      `INSERT INTO product_variants (product_id, sku, price_minor, currency, status)
       SELECT id, 'SKU-' || slug, 1999, 'USD', 'active' FROM products WHERE store_id = $1`,
      [store.id],
    );
    // 20 products carry an SEO override to change.
    for (const p of rows.slice(0, 20)) {
      await c.query(
        "INSERT INTO seo_overrides (org_id, product_id, locale, meta_title, meta_description) VALUES ($1, $2, 'en', $3, $4)",
        [orgId, p.id, `Old title ${p.slug}`, `Old description ${p.slug}`],
      );
    }
    return rows.map((r) => r.id);
  });
  const exported = await runAsOrg(orgId, async (c) => exportCatalog(c, orgId, { storeId: store.id, format: "xlsx" }));
  const parsed = parseSpreadsheet(exported.bytes, { filename: "catalog-export.xlsx" });
  assert.equal(parsed.sheets.find((s) => s.name === "Products").rows.length, 1000, "all 1,000 products export");
  assert.equal(parsed.sheets.find((s) => s.name === "Prices").rows.length, 1000);
  assert.equal(parsed.sheets.find((s) => s.name === "SEO").rows.length, 20, "the 20 SEO overrides export");
  const prices = parsed.sheets.find((s) => s.name === "Prices");
  for (let i = 0; i < 100; i++) prices.rows[i].selling_price = 29.99;
  const seo = parsed.sheets.find((s) => s.name === "SEO");
  for (let i = 0; i < 20; i++) seo.rows[i].meta_title = `New title ${i + 1}`;
  const edited = renderXlsxWorkbook(parsed.sheets.map((s) => ({ name: s.name, columns: s.columns, rows: s.rows.map((r) => { const { __row, ...rest } = r; return rest; }) })));
  const { job, manifest } = await runAsOrg(orgId, async (c) => {
    const created = await createImportJob(c, orgId, { storeId: store.id, kind: "upsert", filename: "catalog.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileBytes: edited });
    return validateImportJob(c, orgId, created.id);
  });
  assert.equal(manifest.totals.update, 120, "exactly the 100 price + 20 SEO changes update");
  assert.equal(manifest.totals.invalid, 0);
  const committed = await runAsOrg(orgId, async (c) => commitImportJob(c, orgId, job.id, { confirmedRisky: true }));
  assert.equal(committed.job.status, "done");
  assert.equal(committed.manifest.applied.rows, 120);
  const changed = await runAsOrg(orgId, async (c) => (await c.query("SELECT count(*)::int AS n FROM product_variants WHERE price_minor = 2999")).rows[0].n);
  assert.equal(changed, 100, "exactly 100 variants now price 2999; the other 900 are untouched");
  const seoChanged = await runAsOrg(orgId, async (c) => (await c.query("SELECT count(*)::int AS n FROM seo_overrides WHERE meta_title LIKE 'New title %'")).rows[0].n);
  assert.equal(seoChanged, 20, "exactly the 20 SEO titles changed");
  void productIds;
});

test("acceptance-63-2: variant matrix (size/color/region) — no duplicate SKU, stock + image mapping correct", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "acc63-matrix");
  const sizes = ["S", "M", "L"];
  const colors = ["Red", "Blue", "Green"];
  const regions = ["US", "EU"];
  const variantIds = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "acc63-matrix-tee", "Matrix Tee"]);
    for (const [name, position] of [["Size", 0], ["Color", 1], ["Region", 2]]) {
      await c.query("INSERT INTO product_options (product_id, name, position) VALUES ($1, $2, $3)", [product.id, name, position]);
    }
    const ids = [];
    for (const size of sizes) {
      for (const color of colors) {
        for (const region of regions) {
          const sku = `MATRIX-${size}-${color.toUpperCase()}-${region}`;
          const { rows: [v] } = await c.query(
            "INSERT INTO product_variants (product_id, sku, title, price_minor, currency, status) VALUES ($1, $2, $3, 1999, 'USD', 'active') RETURNING id",
            [product.id, sku, `${size} / ${color} / ${region}`],
          );
          ids.push(v.id);
          await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', 10, 0)", [orgId, v.id]);
          await c.query(
            "INSERT INTO product_media (org_id, product_id, variant_id, source_url, alt_text, media_type, is_primary, position) VALUES ($1, $2, $3, $4, $5, 'image', true, 0)",
            [orgId, product.id, v.id, `https://example.test/matrix-${sku.toLowerCase()}.jpg`, `Matrix Tee ${size} ${color} ${region}`],
          );
        }
      }
    }
    return ids;
  });
  assert.equal(variantIds.length, 18, "3 sizes x 3 colors x 2 regions = 18 variants");
  const checks = await runAsOrg(orgId, async (c) => {
    const { rows: [sku] } = await c.query("SELECT COUNT(*)::int AS total, COUNT(DISTINCT sku)::int AS distinct_skus FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE store_id = $1)", [store.id]);
    const { rows: [stock] } = await c.query("SELECT COALESCE(SUM(available_quantity), 0)::int AS total FROM inventory_records WHERE variant_id = ANY($1::uuid[])", [variantIds]);
    const { rows: [images] } = await c.query("SELECT COUNT(*)::int AS n FROM product_media WHERE variant_id = ANY($1::uuid[]) AND is_primary = true", [variantIds]);
    const { rows: [unimaged] } = await c.query(
      `SELECT COUNT(*)::int AS n FROM product_variants v WHERE v.id = ANY($1::uuid[])
        AND (SELECT COUNT(*) FROM product_media m WHERE m.variant_id = v.id AND m.is_primary = true) <> 1`,
      [variantIds],
    );
    return { sku, stock: stock.total, images: images.n, unimaged: unimaged.n };
  });
  assert.equal(checks.sku.total, 18);
  assert.equal(checks.sku.distinct_skus, 18, "no duplicate SKU in the matrix");
  assert.equal(checks.stock, 180, "18 variants x 10 units on hand");
  assert.equal(checks.images, 18, "one primary image per variant");
  assert.equal(checks.unimaged, 0, "every variant maps to exactly one primary image");
  // The (product_id, sku) unique index refuses a duplicate outright.
  await assert.rejects(
    runAsOrg(orgId, async (c) => {
      const { rows: [product] } = await c.query("SELECT id FROM products WHERE store_id = $1", [store.id]);
      await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'MATRIX-S-RED-US', 1999, 'USD', 'active')", [product.id]);
    }),
    (err) => err.code === "23505",
    "a duplicate SKU is refused by the unique index",
  );
  void brand;
});

test("acceptance-63-3: chained customer journey — browse -> search -> PDP -> cart -> checkout -> pay -> fulfil -> deliver -> return -> refund", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, brand } = await seedStore(orgId, "acc63-journey");
  await seedRules(orgId, store, "US", "USD");
  const journey = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
      [store.id, brand.id, "acc63-journey-widget", "Journey Widget", "A widget for the chained journey"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, "ACC63-JOURNEY-SKU"],
    );
    // The bundle step: a curated-box product row, inserted in test
    // setup (its engine belongs to Builder B; the row is the
    // contract between the two slices).
    const { rows: [boxProduct] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "acc63-journey-box", "Journey Curated Box"],
    );
    const { rows: [boxVariant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'USD', 'active') RETURNING id",
      [boxProduct.id, "ACC63-JOURNEY-BOX"],
    );
    const { rows: [box] } = await c.query(
      `INSERT INTO curated_boxes (org_id, store_id, product_id, member_variant_ids, box_price_minor, subscribable, status)
       VALUES ($1, $2, $3, $4::jsonb, 2999, false, 'draft') RETURNING id`,
      [orgId, store.id, boxProduct.id, JSON.stringify([variant.id])],
    );
    await walkMachine(c, "curated_boxes", "curated_boxes", box.id, "active");
    const supplier = await registerSupplier(c, orgId, { name: "Journey Supplier", adapter: "test" });
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'ACC63-SUP', 'Journey Supply') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true)", [variant.id, sp.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 10, 0)", [orgId, variant.id, supplier.id]);
    return { product, variant, boxProduct, boxVariant, box, supplier };
  });
  // 1. Browse: the store lists its active products.
  const browsed = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT id FROM products WHERE store_id = $1 AND status = 'active' ORDER BY slug", [store.id]);
    return rows;
  });
  assert.equal(browsed.length, 2, "widget + curated box are browsable");
  // 2. FTS search finds the widget.
  const found = await runAsOrg(orgId, async (c) => searchProductsFts(c, orgId, { storeId: store.id, query: "Journey Widget" }));
  assert.equal(found.total, 1, "FTS finds the widget");
  assert.equal(found.results[0].slug, "acc63-journey-widget");
  // 3. PDP: product + variants + the box it belongs to.
  const pdp = await runAsOrg(orgId, async (c) => {
    const { rows: [p] } = await c.query("SELECT * FROM products WHERE id = $1", [journey.product.id]);
    const { rows: variants } = await c.query("SELECT * FROM product_variants WHERE product_id = $1 AND status = 'active'", [journey.product.id]);
    const { rows: [box] } = await c.query("SELECT * FROM curated_boxes WHERE product_id = $1 AND status = 'active'", [journey.boxProduct.id]);
    return { product: p, variants, box };
  });
  assert.equal(pdp.product.name, "Journey Widget");
  assert.equal(pdp.variants.length, 1);
  assert.equal(pdp.box.status, "active", "the curated box is active on the PDP");
  // 4. Cart: widget + the curated-box product.
  const carted = await runAsOrg(orgId, async (c) => {
    const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [store.id, tokenHash("acc63-journey-cart")]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, journey.variant.id]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 2999, 'USD')", [cart.id, journey.boxVariant.id]);
    const { rows } = await c.query("SELECT variant_id, unit_price_minor FROM cart_items WHERE cart_id = $1 ORDER BY unit_price_minor", [cart.id]);
    return { cart, lines: rows };
  });
  assert.equal(carted.lines.length, 2, "widget + box in the cart");
  // 5. Checkout: priced from the store's own country rules.
  const checkedOut = await runAsOrg(orgId, async (c) => {
    const { rows: [quote1] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id", [journey.variant.id]);
    const { rows: [quote2] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 2999, 'USD', now(), now() + interval '1 hour') RETURNING id", [journey.boxVariant.id]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [carted.cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [checkout.id, journey.variant.id, quote1.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 2999, 'USD')", [checkout.id, journey.boxVariant.id, quote2.id]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "journey-buyer@example.test", "Journey Buyer"]);
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
      [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [order.id, journey.variant.id, quote1.id]);
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 2999, 'USD')", [order.id, journey.boxVariant.id, quote2.id]);
    return { order, priced };
  });
  assert.equal(await orderStatus(orgId, checkedOut.order.id), "placed", "checkout places the order");
  assert.equal(checkedOut.priced.totalMinor, 1999 + 2999 + checkedOut.priced.freightMinor + checkedOut.priced.taxMinor - checkedOut.priced.discountMinor);
  const totalMinor = checkedOut.priced.totalMinor;
  // 6. Pay (test PSP): placed -> paid, exactly once.
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: checkedOut.order.id, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
  });
  assert.equal(await orderStatus(orgId, checkedOut.order.id), "paid");
  // 7. Delivery promise recorded from the widget's offer (the box
  // variant has no offer, so it is skipped with a named reason).
  const promises = await runAsOrg(orgId, async (c) => recordPromisesForOrder(c, orgId, checkedOut.order.id));
  assert.equal(promises.created.length, 1, "one promise for the widget line");
  assert.equal(promises.skipped.length, 1, "the box line has no supplier offer");
  assert.match(promises.skipped[0].reason, /no_supplier_offer_for_variant/);
  // 8. Fulfilment: pending -> packed -> shipped -> delivered; order
  // paid -> processing -> fulfilled -> delivered.
  await runAsOrg(orgId, async (c) => {
    const { rows: [purchase] } = await c.query("INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 1000, 'USD') RETURNING id", [checkedOut.order.id, journey.supplier.id]);
    const { rows: [fulfilment] } = await c.query("INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id", [checkedOut.order.id, purchase.id]);
    await walkMachine(c, "fulfillments", "fulfillments", fulfilment.id, "packed");
    await walkMachine(c, "fulfillments", "fulfillments", fulfilment.id, "shipped");
    await walkMachine(c, "fulfillments", "fulfillments", fulfilment.id, "delivered");
    await c.query("UPDATE fulfillments SET delivered_at = now() WHERE id = $1", [fulfilment.id]);
    await walkMachine(c, "merchant_orders", "merchant_orders", checkedOut.order.id, "processing");
    await walkMachine(c, "merchant_orders", "merchant_orders", checkedOut.order.id, "fulfilled");
    await walkMachine(c, "merchant_orders", "merchant_orders", checkedOut.order.id, "delivered");
  });
  assert.equal(await orderStatus(orgId, checkedOut.order.id), "delivered");
  // 9. Delivery: the promise outcome is recorded on time.
  const delivered = await runAsOrg(orgId, async (c) => recordDelivery(c, orgId, { orderId: checkedOut.order.id, deliveredAt: new Date() }));
  assert.equal(delivered[0].outcome, "on_time", "delivered inside the promised window");
  // 10. Return: requested -> approved -> received -> completed.
  const ret = await runAsOrg(orgId, async (c) => createReturnRequest(c, orgId, checkedOut.order.id, "Too big — the journey widget did not fit"));
  assert.equal(ret.status, "requested");
  await runAsOrg(orgId, async (c) => approveReturn(c, orgId, ret.id));
  await runAsOrg(orgId, async (c) => receiveReturn(c, orgId, ret.id));
  const completed = await runAsOrg(orgId, async (c) => completeReturn(c, orgId, ret.id));
  assert.equal(completed.status, "completed");
  // 11. Refund: the full total back, order refunded, exactly one refund.
  const refunded = await runAsOrg(orgId, async (c) => issueRefund(c, orgId, provider, { providerIntentId: session.providerIntentId, amountMinor: totalMinor, reason: "acceptance-63 journey return" }));
  assert.equal(refunded.order.status, "refunded");
  const refundCount = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM refunds WHERE order_id = $1", [checkedOut.order.id]);
    return row.n;
  });
  assert.equal(refundCount, 1, "exactly one refund closes the journey");
  void brand;
});

test("acceptance-63-4: substitute flow end to end — out-of-stock -> propose -> accept -> order proceeds; reject -> refund", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "acc63-sub");
  // The original is out of stock: 0 on hand.
  const scenario = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [paid.store.id, paid.brand.id, "acc63-sub-alt", "Substitute Alt"]);
    const { rows: [sub] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1499, 'USD', 'active') RETURNING id", [product.id, "ACC63-SUB-ALT"]);
    const supplier = await registerSupplier(c, orgId, { name: "Sub Supplier 63", adapter: "test" });
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'ACC63-SUB-SUP', 'Substitute Supply') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 800, 'USD', 5, true)", [sub.id, sp.id]);
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", to: "verified_sandbox", verifiedBy: "test" });
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 0, 0)", [orgId, paid.variant.id, supplier.id]);
    return { sub, supplier };
  });
  // Accept path: propose -> accept -> apply -> fulfil; the order proceeds on the replacement.
  const proposal = await runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, {
    orderId: paid.order.id, originalVariantId: paid.variant.id, substituteVariantId: scenario.sub.id,
    fitNote: "Closest in-stock alternative, same size",
  }));
  assert.equal(proposal.status, "proposed");
  assert.equal(proposal.priceMinor, 1499);
  assert.equal(proposal.etaDays, 14, "5-day lead + 9-day US transit max");
  await runAsOrg(orgId, async (c) => acceptSubstitute(c, orgId, proposal.id));
  const applied = await runAsOrg(orgId, async (c) => applySubstitute(c, orgId, proposal.id, provider));
  assert.equal(applied.refundedMinor, 500, "the cheaper substitute refunds the 500 difference on the paid order");
  assert.equal(applied.replacementOrder.status, "placed");
  assert.equal(applied.originalOrder.status, "partially_refunded");
  const fulfilled = await runAsOrg(orgId, async (c) => fulfillSubstitute(c, orgId, proposal.id));
  assert.equal(fulfilled.status, "fulfilled", "the order proceeds on the substitute");
  // Reject path: a second paid order, proposal rejected, full refund.
  const paid2 = await seedPaidOrder(orgId, "acc63-sub-reject");
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 0, 0)", [orgId, paid2.variant.id, scenario.supplier.id]);
  });
  const proposal2 = await runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, {
    orderId: paid2.order.id, originalVariantId: paid2.variant.id, substituteVariantId: scenario.sub.id,
    fitNote: "Same alternative offered",
  }));
  const rejected = await runAsOrg(orgId, async (c) => rejectSubstitute(c, orgId, proposal2.id));
  assert.equal(rejected.status, "rejected");
  const refunded = await runAsOrg(orgId, async (c) => issueRefund(c, orgId, provider, { providerIntentId: paid2.providerIntentId, amountMinor: paid2.totalMinor, reason: "acceptance-63 substitute rejected — full refund" }));
  assert.equal(refunded.order.status, "refunded", "the rejected substitute ends in a full refund");
  // Decision trail intact: every step audited, in order.
  const trail = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2 ORDER BY created_at", [orgId, proposal.id]);
    return rows.map((r) => r.action);
  });
  assert.deepEqual(trail, ["substitute_proposed", "substitute_accepted", "substitute_applied", "substitute_fulfilled"]);
  const trail2 = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2 ORDER BY created_at", [orgId, proposal2.id]);
    return rows.map((r) => r.action);
  });
  assert.deepEqual(trail2, ["substitute_proposed", "substitute_rejected"]);
});

test("acceptance-63-6: ads write-behind-allowance + rollback E2E (test provider only)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "acc63-ads");
  // No policy yet: no allowance exists.
  assert.equal(await runAsOrg(orgId, async (c) => getActivePolicy(c, orgId)), null);
  // The explicit allowance: 5000/day, bounded autonomy.
  await runAsOrg(orgId, async (c) => setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 1000, dailyAdBudgetMinor: 5000 }));
  const allowance = await runAsOrg(orgId, async (c) => getActivePolicy(c, orgId));
  assert.equal(allowance.dailyAdBudgetMinor, 5000, "the allowance is explicit and on file");
  // A write above the allowance is refused BEFORE any row exists.
  await assert.rejects(
    runAsOrg(orgId, async (c) => createHubCampaign(c, orgId, store.id, { provider: "test", name: "Too big", dailyBudgetMinor: 6000, currency: "USD" })),
    (err) => err.code === "ads_policy_cap_exceeded",
  );
  // A write behind the allowance lands on the test provider.
  const campaign = await runAsOrg(orgId, async (c) => createHubCampaign(c, orgId, store.id, { provider: "test", name: "Within allowance", dailyBudgetMinor: 4000, currency: "USD" }));
  assert.equal(campaign.status, "active", "the test provider campaign is live");
  assert.equal(Number(campaign.daily_budget_minor), 4000);
  // Roll back: remove the campaign AND the allowance grant, then
  // prove both are gone — the state is exactly as before.
  await runAsOrg(orgId, async (c) => {
    await c.query("DELETE FROM ad_campaigns WHERE id = $1", [campaign.id]);
    await c.query("DELETE FROM ai_policies WHERE org_id = $1", [orgId]);
  });
  assert.equal(await runAsOrg(orgId, async (c) => getActivePolicy(c, orgId)), null, "the allowance is restored to none");
  const remaining = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM ad_campaigns WHERE org_id = $1", [orgId]);
    return row.n;
  });
  assert.equal(remaining, 0, "no campaign survives the rollback");
});

test("acceptance-63-8: country tests — duty, returns-by-country, regional restrictions, translation, payment eligibility", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "acc63-country");
  // Duty estimates from the seeded rates.
  await runAsOrg(orgId, async (c) => getOrSeedDutyRates(c, orgId));
  await runAsOrg(orgId, async (c) => setDutyRate(c, orgId, "US", { dutyRateBps: 1000, deMinimisMinor: 5000 }));
  await runAsOrg(orgId, async (c) => setDutyRate(c, orgId, "IN", { dutyRateBps: 2000, deMinimisMinor: null }));
  await runAsOrg(orgId, async (c) => setDutyRate(c, orgId, "DE", { dutyRateBps: 1500, deMinimisMinor: 10000 }));
  const usDuty = await runAsOrg(orgId, async (c) => estimateDuty(c, orgId, { storeId: store.id, countryCode: "US", goodsMinor: 10000, currency: "USD", hsCode: "6403.99" }));
  assert.equal(usDuty.dutyMinor, 1000, "10% of 10000");
  const inDuty = await runAsOrg(orgId, async (c) => estimateDuty(c, orgId, { storeId: store.id, countryCode: "IN", goodsMinor: 10000, currency: "USD", hsCode: "6403.99" }));
  assert.equal(inDuty.dutyMinor, 2000, "20% of 10000, no de minimis on file");
  const deMinimis = await runAsOrg(orgId, async (c) => estimateDuty(c, orgId, { storeId: store.id, countryCode: "DE", goodsMinor: 5000, currency: "USD", hsCode: "6403.99" }));
  assert.equal(deMinimis.dutyMinor, 0, "below the DE de minimis, duty is 0");
  assert.equal(deMinimis.note, "below_de_minimis");
  const noHs = await runAsOrg(orgId, async (c) => estimateDuty(c, orgId, { storeId: store.id, countryCode: "US", goodsMinor: 10000, currency: "USD" }));
  assert.equal(noHs.dutyMinor, null, "no HS code, no estimate — null with a named reason, never a guess");
  assert.equal(noHs.note, "duty_unknown: no_hs_code");
  // Returns by country: one US order, one IN order, one return each.
  const usOrder = await seedPaidOrder(orgId, "acc63-country-us", { country: "US", currency: "USD" });
  const inOrder = await seedPaidOrder(orgId, "acc63-country-in", { country: "IN", currency: "INR" });
  await runAsOrg(orgId, async (c) => createReturnRequest(c, orgId, usOrder.order.id, "Wrong size (US)"));
  await runAsOrg(orgId, async (c) => createReturnRequest(c, orgId, inOrder.order.id, "Wrong size (IN)"));
  const byCountry = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query(
      `SELECT q.country, COUNT(*)::int AS n
         FROM return_requests rr
         JOIN merchant_orders o ON o.id = rr.order_id
         JOIN checkout_price_quotes q ON q.id = o.price_quote_id
        WHERE o.id = ANY($1::uuid[]) GROUP BY q.country ORDER BY q.country`,
      [[usOrder.order.id, inOrder.order.id]],
    );
    return Object.fromEntries(rows.map((r) => [r.country, r.n]));
  });
  assert.deepEqual(byCountry, { IN: 1, US: 1 }, "one return per country, counted from real rows");
  // Regional restrictions: the store ships to US and IN only — a
  // FR checkout is refused with the market code, never priced.
  const { store: frStore } = await seedStore(orgId, "acc63-country-fr");
  await seedRules(orgId, frStore, "US", "USD");
  const frCheckout = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, 'fr-widget', 'FR Widget', 'active') RETURNING id", [frStore.id]);
    const { rows: [variant] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'FR-SKU', 1999, 'USD', 'active') RETURNING id", [product.id]);
    const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id", [frStore.id, tokenHash("acc63-fr-cart")]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, 1999, 'USD', now(), now() + interval '1 hour') RETURNING id", [variant.id]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, variant.id]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, 1999, 'USD')", [checkout.id, variant.id, quote.id]);
    return checkout;
  });
  await assert.rejects(
    runAsOrg(orgId, async (c) => priceCheckout(c, { checkoutId: frCheckout.id, country: "FR" })),
    (err) => err.code === "market_not_shippable",
    "FR has no shipping rule, so the market is closed",
  );
  // Translation: Hindi enabled for the store, a published product
  // name translation reads back in Hindi.
  const hiProduct = await runAsOrg(orgId, async (c) => {
    const { rows: [p] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, 'hi-widget', 'Hindi Widget', 'active') RETURNING id", [store.id]);
    return p;
  });
  await runAsOrg(orgId, async (c) => enableLocale(c, orgId, store.id, "hi"));
  await runAsOrg(orgId, async (c) => {
    await c.query(
      `INSERT INTO translations (org_id, store_id, subject_type, subject_id, field, locale, source_text, translated_text, status)
       VALUES ($1, $2, 'product', $3, 'name', 'hi', 'Hindi Widget', 'हिन्दी विजेट', 'published')`,
      [orgId, store.id, hiProduct.id],
    );
  });
  const hiText = await runAsOrg(orgId, async (c) => getPublishedTranslation(c, { subjectType: "product", subjectId: hiProduct.id, field: "name", locale: "hi" }));
  assert.equal(hiText, "हिन्दी विजेट");
  // Payment-method eligibility: the test PSP configured + active
  // is eligible; a store with no PSP config is not.
  const pspConfig = await runAsOrg(orgId, async (c) => configureStorePsp(c, orgId, store.id, { provider: "test", mode: "test", vaultRef: "vault://test/psp" }));
  await runAsOrg(orgId, async (c) => activateStorePsp(c, orgId, pspConfig.id));
  const configs = await runAsOrg(orgId, async (c) => listStorePspConfigs(c, orgId, store.id));
  assert.equal(configs.filter((cfg) => cfg.status === "active").length, 1, "one active test PSP config — eligible");
  const noPsp = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM store_psp_configs WHERE store_id = $1 AND status = 'active'", [frStore.id]);
    return rows[0].n;
  });
  assert.equal(noPsp, 0, "no active PSP config on the FR store — not eligible");
});

test("acceptance-63-9: tenant isolation — cross-tenant read + write attempts fail", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "acc63-tenant");
  const scenario = await runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [paid.store.id, paid.brand.id, "acc63-tenant-alt", "Tenant Alt"]);
    const { rows: [sub] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1499, 'USD', 'active') RETURNING id", [product.id, "ACC63-TENANT-SUB"]);
    const supplier = await registerSupplier(c, orgId, { name: "Tenant Supplier", adapter: "test" });
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'ACC63-TEN-SUP', 'Tenant Supply') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 800, 'USD', 5, true)", [sub.id, sp.id]);
    await walkCapability(c, orgId, { supplierId: supplier.id, capability: "create_order", to: "verified_sandbox", verifiedBy: "test" });
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 0, 0)", [orgId, paid.variant.id, supplier.id]);
    return { sub };
  });
  const proposal = await runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, {
    orderId: paid.order.id, originalVariantId: paid.variant.id, substituteVariantId: scenario.sub.id, fitNote: "tenant test",
  }));
  const cwv = await runAsOrg(orgId, async (c) => recordCwvMeasurement(c, orgId, { storeId: paid.store.id, pagePath: "/", lcpMs: 1100, source: "playwright" }));
  // Reads: the other tenant sees nothing on the new wave-0067 tables or the order.
  const foreignReads = await runAsOrg(otherOrgId, async (c) => {
    const { rows: subs } = await c.query("SELECT COUNT(*)::int AS n FROM substitute_proposals WHERE org_id = $1", [orgId]);
    const { rows: cwvs } = await c.query("SELECT COUNT(*)::int AS n FROM s67_cwv_measurements WHERE org_id = $1", [orgId]);
    const { rows: orders } = await c.query("SELECT COUNT(*)::int AS n FROM merchant_orders WHERE id = $1", [paid.order.id]);
    return { subs: subs[0].n, cwvs: cwvs[0].n, orders: orders[0].n };
  });
  assert.deepEqual(foreignReads, { subs: 0, cwvs: 0, orders: 0 }, "RLS hides every foreign row, wave-0067 tables included");
  // Writes: the other tenant cannot accept the foreign proposal,
  // cannot propose against the foreign order, and cannot update
  // the foreign rows directly (0 rows affected, never an error
  // that leaks the row's existence).
  await assert.rejects(
    runAsOrg(otherOrgId, async (c) => acceptSubstitute(c, otherOrgId, proposal.id)),
    (err) => err.code === "substitute_not_found",
  );
  await assert.rejects(
    runAsOrg(otherOrgId, async (c) => proposeSubstitute(c, otherOrgId, {
      orderId: paid.order.id, originalVariantId: paid.variant.id, substituteVariantId: scenario.sub.id,
    })),
    (err) => err.code === "substitute_order_not_found",
  );
  const foreignUpdate = await runAsOrg(otherOrgId, async (c) => {
    const { rowCount } = await c.query("UPDATE substitute_proposals SET status = 'accepted' WHERE id = $1", [proposal.id]);
    const { rowCount: cwvCount } = await c.query("UPDATE s67_cwv_measurements SET lcp_ms = 1 WHERE id = $1", [cwv.id]);
    return { proposal: rowCount, cwv: cwvCount };
  });
  assert.deepEqual(foreignUpdate, { proposal: 0, cwv: 0 }, "direct cross-tenant writes affect nothing");
  // The rows are untouched in their own org.
  assert.equal((await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM substitute_proposals WHERE id = $1", [proposal.id]);
    return row.status;
  })), "proposed");
});

test("acceptance-63-10: AI action proof chain — event -> insight -> proposal -> policy -> approval -> action -> provider confirmation -> reconciliation -> impact", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const paid = await seedPaidOrder(orgId, "acc63-proof", { settle: true });
  // Event: a 6% rival price move opens an event + prediction.
  const event = await runAsOrg(orgId, async (c) => {
    const rival = await createCompetitor(c, orgId, paid.store.id, { name: "Rival", source: "manual", url: "https://rival.example.test" });
    await recordCompetitorPrice(c, orgId, paid.store.id, rival.id, { productId: paid.product.id, priceMinor: 1999, currency: "USD" });
    const big = await recordCompetitorPrice(c, orgId, paid.store.id, rival.id, { productId: paid.product.id, priceMinor: 2119, currency: "USD" });
    await acknowledgePriceEvent(c, orgId, big.event.id);
    await recordCompetitorPrice(c, orgId, paid.store.id, rival.id, { productId: paid.product.id, priceMinor: 2199, currency: "USD" });
    await gradeRadarPrediction(c, orgId, big.event.id);
    return big.event;
  });
  assert.equal(event.delta_bps, 600);
  // Policy: bounded autonomy, 10% margin floor, 5000/day ad allowance.
  await runAsOrg(orgId, async (c) => setPolicy(c, orgId, { authorityMode: "bounded_autonomy", marginFloorBps: 1000, dailyAdBudgetMinor: 5000 }));
  const policy = await runAsOrg(orgId, async (c) => getActivePolicy(c, orgId));
  assert.ok(policy, "the policy is the proposal's guardrail");
  const floor = await runAsOrg(orgId, async (c) => checkMarginFloor(c, orgId, { variantId: paid.variant.id, priceMinor: 1500 }));
  assert.equal(floor.passes, true, "1500 clears the 10% floor over the 1000 cost");
  // Insight -> proposal: opportunity + action plan.
  const opportunity = await runAsOrg(orgId, async (c) => {
    const opp = await createOpportunity(c, orgId, { source: "radar", title: "Rival raised prices 6%", scores: { demand: 0.8, profitability: 0.7, risk: 0.2 } });
    await transitionOpportunity(c, orgId, opp.id, "researching");
    await transitionOpportunity(c, orgId, opp.id, "approved");
    return opp;
  });
  const plan = await runAsOrg(orgId, async (c) => {
    const p = await createActionPlan(c, orgId, {
      opportunityId: opportunity.id,
      steps: [{ kind: "set_price", payload: { variantId: paid.variant.id, newPriceMinor: 1500 } }],
    });
    // Approval: the plan is approved before it runs.
    await transitionPlan(c, orgId, p.id, "approved");
    return p;
  });
  // Action: the plan executes and the price really changes.
  const executed = await runAsOrg(orgId, async (c) => executePlan(c, orgId, { planId: plan.id }));
  assert.equal(executed.status, "done");
  const newPrice = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT price_minor FROM product_variants WHERE id = $1", [paid.variant.id]);
    return Number(row.price_minor);
  });
  assert.equal(newPrice, 1500, "the action moved the real price");
  // Provider confirmation: a test-provider campaign is created and live.
  const campaign = await runAsOrg(orgId, async (c) => createHubCampaign(c, orgId, paid.store.id, { provider: "test", name: "Proof campaign", dailyBudgetMinor: 1000, currency: "USD" }));
  assert.equal(campaign.status, "active");
  // Reconciliation: the day reconciles with zero variance (ledger
  // revenue = orders revenue, settlement imported, no ad spend).
  await runAsOrg(orgId, async (c) => {
    const { rows: [cash] } = await c.query("INSERT INTO ledger_accounts (org_id, code, name, account_type, currency) VALUES ($1, 'cash', 'Cash', 'asset', 'USD') RETURNING id", [orgId]);
    const { rows: [rev] } = await c.query("INSERT INTO ledger_accounts (org_id, code, name, account_type, currency) VALUES ($1, 'revenue', 'Revenue', 'revenue', 'USD') RETURNING id", [orgId]);
    const { rows: [journal] } = await c.query("INSERT INTO ledger_journals (org_id, reporting_currency, memo) VALUES ($1, 'USD', 'acceptance-63 proof') RETURNING id", [orgId]);
    await c.query("INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', 2748, 'USD')", [orgId, journal.id, cash.id]);
    await c.query("INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'credit', 2748, 'USD')", [orgId, journal.id, rev.id]);
  });
  const run = await runAsOrg(orgId, async (c) => reconcileDay(c, orgId, { date: today, reportingCurrency: "USD" }));
  assert.equal(run.status, "reconciled");
  assert.equal(run.variance_minor, 0);
  // Impact: the margin recomputes from source rows, and the
  // decision is recorded with every link, then confirmed.
  const margin = await runAsOrg(orgId, async (c) => computeOrderMargin(c, orgId, paid.order.id));
  assert.equal(margin.realizedMarginMinor, 999, "2748 - 1000 - 499 - 250");
  const decision = await runAsOrg(orgId, async (c) => recordDecision(c, orgId, {
    planId: plan.id, opportunityId: opportunity.id, department: "ai_ceo",
    decision: "Cut the price to 1500 after the rival's 6% rise — margin stays above the floor",
    evidence: {
      priceEventId: event.id, deltaBps: 600, predictionId: event.prediction_id,
      planId: plan.id, opportunityId: opportunity.id, campaignId: campaign.id,
      reconciliationRunId: run.id, reconciliationStatus: run.status,
      marginMinor: margin.realizedMarginMinor, newPriceMinor: 1500,
    },
  }));
  await runAsOrg(orgId, async (c) => setDecisionOutcome(c, orgId, decision.id, "confirmed"));
  const trail = await runAsOrg(orgId, async (c) => listDecisions(c, orgId, {}));
  const mine = trail.find((d) => d.id === decision.id);
  assert.ok(mine, "the decision is on the trail");
  assert.equal(mine.outcome, "confirmed");
  assert.equal(mine.evidence.priceEventId, event.id);
  assert.equal(mine.evidence.planId, plan.id);
  assert.equal(mine.evidence.campaignId, campaign.id);
  assert.equal(mine.evidence.reconciliationRunId, run.id);
  assert.equal(mine.evidence.marginMinor, 999);
  const audit = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id IN ($2, $3) ORDER BY created_at", [orgId, opportunity.id, plan.id]);
    return rows.map((r) => r.action);
  });
  assert.ok(audit.includes("opportunity_approved"), "the opportunity approval is audited");
  assert.ok(audit.includes("plan_approved"), "the plan approval is audited");
  assert.ok(audit.includes("plan_done"), "the plan completion is audited");
});

test("acceptance-63-11: reliability — queue overflow alerts + backpressure, webhook replay idempotent, partial outage degraded mode", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedStore(orgId, "acc63-reliability");
  // Queue overflow: 12 pending outbox messages, all older than
  // the 1-hour staleness threshold.
  await runAsOrg(orgId, async (c) => {
    for (let i = 0; i < 12; i++) {
      await c.query(
        `INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key, status, created_at)
         VALUES ($1, 'test', 'test.overflow', $2::jsonb, $3, 'pending', now() - interval '2 hours')`,
        [orgId, JSON.stringify({ n: i }), `acc63-overflow-${i}`],
      );
    }
  });
  const { findings } = await runAsOrg(orgId, async (c) => scanOpsAlerts(c, orgId, {}));
  const backlog = findings.find((f) => f.check === "outbox_backlog");
  assert.ok(backlog, "the stale backlog raises an ops alert");
  assert.equal(backlog.severity, "high");
  assert.match(backlog.title, /12 pending message/);
  // Backpressure, proven at the retry layer: the claim is bounded
  // at OUTBOX_RELAY_CLAIM_LIMIT (10) — claim_outbox_messages
  // materialises the claimed ids in a CTE (wave 0067 fix for the
  // wave-0066 defect, where claim(10) returned all 12 because the
  // FOR UPDATE SKIP LOCKED subquery was re-evaluated once per
  // outer row). A failing deliver puts every claimed row on
  // exponential backoff (2^attempts minutes), and an immediate
  // relay claims nothing that is backed off — only rows the
  // bounded claim never reached.
  let delivered = 0;
  const failedRun = await runAsOrg(orgId, async (c) => relayOutbox(c, orgId, { deliver: async () => { throw new Error("downstream down"); } }));
  assert.equal(failedRun.claimed, 10, "the claim is bounded at OUTBOX_RELAY_CLAIM_LIMIT (10)");
  assert.equal(failedRun.failed, 10);
  assert.equal(failedRun.dead, 0, "attempts 1 < maxAttempts 5, so nothing is dead yet");
  const backedOff = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM outbox_messages WHERE org_id = $1 AND status = 'pending' AND next_attempt_at > now()", [orgId]);
    return row.n;
  });
  assert.equal(backedOff, 10, "the 10 claimed rows sit on a future backoff");
  // The 2 rows the bounded claim never reached are still due, so
  // an immediate retry claims exactly those 2 — and nothing that
  // is backed off.
  const immediateRetry = await runAsOrg(orgId, async (c) => relayOutbox(c, orgId, { deliver: async () => { delivered += 1; } }));
  assert.equal(immediateRetry.claimed, 2, "only the 2 never-claimed rows are due");
  assert.equal(delivered, 2);
  const thirdRun = await runAsOrg(orgId, async (c) => relayOutbox(c, orgId, { deliver: async () => { delivered += 1; } }));
  assert.equal(thirdRun.claimed, 0, "backoff paces the retry — nothing backed off is re-claimed immediately");
  assert.equal(delivered, 2);
  // Once the backoff expires the backlog drains, each message
  // delivered exactly once.
  await runAsOrg(orgId, async (c) => {
    await c.query("UPDATE outbox_messages SET next_attempt_at = now() - interval '1 minute' WHERE org_id = $1", [orgId]);
  });
  const drained = await runAsOrg(orgId, async (c) => relayOutbox(c, orgId, { deliver: async () => { delivered += 1; } }));
  assert.equal(drained.sent, 10);
  assert.equal(delivered, 12, "every message delivered exactly once");
  const empty = await runAsOrg(orgId, async (c) => relayOutbox(c, orgId, { deliver: async () => { delivered += 1; } }));
  assert.equal(empty.claimed, 0, "nothing left to claim");
  assert.equal(delivered, 12, "no duplicate deliveries");
  // Webhook replay: the same event delivered twice applies once.
  const sourceEventId = `acc63-webhook-${randomUUID()}`;
  const firstDelivery = await runAsOrg(orgId, async (c) => recordEventSafe(c, orgId, { type: "order_paid", sourceEventId, occurredAt: new Date(), payload: { orderId: randomUUID(), totalMinor: 2748 } }));
  assert.equal(firstDelivery.recorded, true);
  assert.equal(firstDelivery.duplicate, false);
  const replay = await runAsOrg(orgId, async (c) => recordEventSafe(c, orgId, { type: "order_paid", sourceEventId, occurredAt: new Date(), payload: { orderId: randomUUID(), totalMinor: 2748 } }));
  assert.equal(replay.duplicate, true, "the replay is recognised as a duplicate");
  const factCount = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT COUNT(*)::int AS n FROM analytics_facts WHERE org_id = $1 AND source_event_id = $2", [orgId, sourceEventId]);
    return row.n;
  });
  assert.equal(factCount, 1, "one fact row for two deliveries");
  // Partial outage: the Meta provider is down (not connected), so
  // its write fails — but orders still place through the working
  // test path (degraded mode, not a hard outage).
  const { store } = await seedStore(orgId, "acc63-outage");
  await assert.rejects(
    runAsOrg(orgId, async (c) => createHubCampaign(c, orgId, store.id, { provider: "meta", name: "Meta during outage", dailyBudgetMinor: 1000, currency: "USD" })),
    (err) => err.code === "ads_provider_not_connected",
    "the down provider refuses the write",
  );
  const paid = await seedPaidOrder(orgId, "acc63-outage-order");
  assert.equal(await orderStatus(orgId, paid.order.id), "paid", "orders still place while the provider is down");
});

test("acceptance-63-12: SEO/design — hreflang tags from real store locales, i18n-SEO, CWV recorded", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store } = await seedStore(orgId, "acc63-seo");
  // Two locales enabled: English (default) + Hindi.
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO store_locales (org_id, store_id, locale, is_default) VALUES ($1, $2, 'en', true)", [orgId, store.id]);
    await c.query("INSERT INTO store_locales (org_id, store_id, locale, is_default) VALUES ($1, $2, 'hi', false)", [orgId, store.id]);
  });
  const locales = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT locale, is_default FROM store_locales WHERE store_id = $1 ORDER BY is_default DESC, locale", [store.id]);
    return rows;
  });
  const tags = buildHreflangTags(locales, "https://shop.example.test/");
  assert.deepEqual(tags, [
    { locale: "en", href: "https://shop.example.test/" },
    { locale: "hi", href: "https://shop.example.test/?lang=hi" },
    { locale: "x-default", href: "https://shop.example.test/" },
  ], "one tag per enabled locale + x-default, default on the canonical");
  const html = shell({ title: "Shop", body: "<p>hi</p>", canonical: "https://shop.example.test/", hreflang: tags });
  assert.match(html, /<link rel="alternate" hreflang="en" href="https:\/\/shop\.example\.test\/">/);
  assert.match(html, /<link rel="alternate" hreflang="hi" href="https:\/\/shop\.example\.test\/\?lang=hi">/);
  assert.match(html, /<link rel="alternate" hreflang="x-default" href="https:\/\/shop\.example\.test\/">/);
  // A store with one locale only emits a single self-referencing hreflang (x-default).
  const single = buildHreflangTags([{ locale: "en", is_default: true }], "https://shop.example.test/");
  assert.deepEqual(single, [{ locale: "x-default", href: "https://shop.example.test/" }]);
  // A store with NO store_locales rows still has its resolved
  // default locale, so it still emits the single x-default tag
  // (this is what the live home page renders for a fresh store).
  const noRows = buildHreflangTags([], "https://shop.example.test/", "en");
  assert.deepEqual(noRows, [{ locale: "x-default", href: "https://shop.example.test/" }]);
  const noRowsDefault = buildHreflangTags([], "https://shop.example.test/");
  assert.deepEqual(noRowsDefault, [{ locale: "x-default", href: "https://shop.example.test/" }]);
  // An unsupported default locale emits nothing, never a made-up tag.
  assert.deepEqual(buildHreflangTags([], "https://shop.example.test/", "xx"), []);
  // Unknown locale codes are dropped, never emitted.
  const filtered = buildHreflangTags(
    [{ locale: "en", is_default: true }, { locale: "xx", is_default: false }],
    "https://shop.example.test/",
  );
  assert.deepEqual(filtered, [{ locale: "x-default", href: "https://shop.example.test/" }]);
  // i18n-SEO: a Hindi translation exists for the product, so the
  // Hindi page has real content to serve (not an empty locale).
  const product = await runAsOrg(orgId, async (c) => {
    const { rows: [p] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, 'seo-widget', 'SEO Widget', 'active') RETURNING id", [store.id]);
    return p;
  });
  await runAsOrg(orgId, async (c) => enableLocale(c, orgId, store.id, "hi"));
  await runAsOrg(orgId, async (c) => {
    await c.query(
      `INSERT INTO translations (org_id, store_id, subject_type, subject_id, field, locale, source_text, translated_text, status)
       VALUES ($1, $2, 'product', $3, 'name', 'hi', 'SEO Widget', 'एसईओ विजेट', 'published')`,
      [orgId, store.id, product.id],
    );
  });
  const hiName = await runAsOrg(orgId, async (c) => getPublishedTranslation(c, { subjectType: "product", subjectId: product.id, field: "name", locale: "hi" }));
  assert.equal(hiName, "एसईओ विजेट");
  // CWV: a playwright measurement for the home page is recorded
  // with its budget evaluation (the live browser run is in
  // tests/e2e/s67-cwv.test.mjs; this row is the record it writes).
  const measured = await runAsOrg(orgId, async (c) => recordCwvMeasurement(c, orgId, {
    storeId: store.id, pagePath: "/", lcpMs: 1200, inpMs: 80, clsMilli: 12, source: "playwright",
  }));
  assert.equal(measured.evaluation.passes, true);
  // The keyboard/screen-reader journey itself runs in Playwright
  // (tests/e2e/s67-a11y-journey.test.mjs) — it needs a browser,
  // so it lives outside this DB suite by design.
});

test("acceptance-63 drift: migration 0067 state total is 841", { skip: !hasDb && skipReason }, async () => {
  const total = await ctx.app.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total.rows[0].n, 841, "672 (through 0066) + 63 (0067) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  const { rows } = await ctx.app.query(
    "SELECT entity, COUNT(*)::int AS n FROM state_transitions WHERE entity IN ('substitute_proposals', 'curated_boxes') GROUP BY entity ORDER BY entity",
  );
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.entity, r.n])), {
    curated_boxes: 4,
    substitute_proposals: 6,
  });
});
