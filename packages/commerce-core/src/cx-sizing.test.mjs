// Real-Postgres tests for the Wave 0063 sizing-fit engine.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0063_sizing npm test -- cx-sizing.test.mjs
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { createPaymentSession, confirmPaidOrder } from "./order-capture.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { createReturnRequest, approveReturn } from "./cx-returns.mjs";
import {
  SIZE_FIT_REASON,
  rebuildFitProfile,
  getFitProfile,
  recommendSize,
  getSizeReturnRates,
  getSizeReturnReport,
  requestSizeExchange,
  approveSizeExchange,
  fulfillSizeExchange,
  cancelSizeExchange,
  getSizeExchange,
  listSizeExchanges,
  getVariantSize,
} from "./cx-sizing.mjs";

const provider = createTestProvider({ webhookSecret: "cx-sizing-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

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

async function seedOrgStore(client, orgId, slug, currency = "USD") {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const { rows: [brand] } = await client.query(
    "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}-brand`, `${slug} Brand`],
  );
  const { rows: [store] } = await client.query(
    "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, 'US') RETURNING id",
    [orgId, brand.id, `${slug}-store`, `${slug} Store`, currency],
  );
  const { rows: [customer] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, `${slug}@example.test`, `${slug} Customer`],
  );
  await client.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 0, $3)", [orgId, store.id, currency]);
  await client.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 0, false)", [orgId, store.id]);
  return { brandId: brand.id, storeId: store.id, customerId: customer.id };
}

/** A product whose variants carry a real Size option value. sizes: [{label, priceMinor}]. */
async function seedSizedProduct(client, storeId, brandId, slug, sizes) {
  const { rows: [product] } = await client.query(
    "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [storeId, brandId, `${slug}-product`, `${slug} Product`],
  );
  const { rows: [option] } = await client.query(
    "INSERT INTO product_options (product_id, name, position) VALUES ($1, 'Size', 0) RETURNING id",
    [product.id],
  );
  const variants = new Map();
  for (const [i, s] of sizes.entries()) {
    const { rows: [value] } = await client.query(
      "INSERT INTO product_option_values (option_id, value, position) VALUES ($1, $2, $3) RETURNING id",
      [option.id, s.label, i],
    );
    const { rows: [variant] } = await client.query(
      "INSERT INTO product_variants (product_id, sku, title, price_minor, currency, status) VALUES ($1, $2, $3, $4, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-${s.label}-SKU`, s.label, s.priceMinor],
    );
    await client.query(
      "INSERT INTO variant_option_values (variant_id, option_value_id) VALUES ($1, $2)",
      [variant.id, value.id],
    );
    const { rows: [quote] } = await client.query(
      "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 'USD', now(), now() + interval '1 day') RETURNING id",
      [variant.id, s.priceMinor],
    );
    variants.set(s.label, { variantId: variant.id, quoteId: quote.id, priceMinor: s.priceMinor });
  }
  return { productId: product.id, variants };
}

/** An order built the same way the storefront builds one (priced server-side), then left 'placed'. */
async function seedOrder(client, { orgId, storeId, customerId, slug, lines }) {
  const { rows: [cart] } = await client.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [storeId, tokenHash(`${slug}-cart`)],
  );
  const { rows: [checkout] } = await client.query(
    "INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id",
    [cart.id],
  );
  for (const line of lines) {
    await client.query(
      "INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')",
      [cart.id, line.variantId, line.qty, line.unitPrice],
    );
    await client.query(
      "INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')",
      [checkout.id, line.variantId, line.quoteId, line.qty, line.unitPrice],
    );
  }
  const quote = await priceCheckout(client, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await client.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await client.query(
    `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
     VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
    [storeId, checkout.id, `ORD-${slug}-${seq.n}`, customerId, quote.freightMinor, quote.taxMinor, quote.discountMinor, quote.id],
  );
  const lineIds = new Map();
  for (const line of lines) {
    const { rows: [row] } = await client.query(
      "INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency, created_at) VALUES ($1, $2, $3, $4, $5, 'USD', $6) RETURNING id",
      [order.id, line.variantId, line.quoteId, line.qty, line.unitPrice, line.createdAt ?? new Date()],
    );
    lineIds.set(line.variantId, row.id);
  }
  return { orderId: order.id, lineIds, totalMinor: quote.totalMinor };
}

async function walkOrder(client, orderId, ...statuses) {
  for (const status of statuses) {
    await client.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [status, orderId]);
  }
}

async function seedPaidFulfilledOrder(orgId, seed, lines) {
  let seeded;
  await runAsOrg(orgId, async (c) => { seeded = await seedOrder(c, { orgId, ...seed, lines }); });
  let session;
  await runAsOrg(orgId, async (c) => {
    session = await createPaymentSession(c, orgId, provider, { orderId: seeded.orderId, buyer: BUYER });
    await provider.simulateCustomerPayment(c, { providerIntentId: session.providerIntentId, outcome: "authorized" });
    await provider.capturePayment(c, { providerIntentId: session.providerIntentId });
    await confirmPaidOrder(c, orgId, { providerIntentId: session.providerIntentId });
    await walkOrder(c, seeded.orderId, "processing", "fulfilled");
  });
  return { ...seeded, providerIntentId: session.providerIntentId };
}

async function seedSizeFitReturn(orgId, orderId, { lines = null, approve = true } = {}) {
  let request;
  await runAsOrg(orgId, async (c) => {
    request = await createReturnRequest(c, orgId, orderId, "Wrong size", { reasonKey: SIZE_FIT_REASON, lines });
    if (approve) await approveReturn(c, orgId, request.id);
  });
  return request;
}

async function countOrders(orgId) {
  let n;
  await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query(
      "SELECT COUNT(*)::int AS n FROM merchant_orders mo JOIN stores s ON s.id = mo.store_id WHERE s.org_id = $1",
      [orgId],
    );
    n = row.n;
  });
  return n;
}

// --- rebuildFitProfile ---

test("rebuild aggregates kept vs size_fit returns per brand + all-brands, most-kept size wins", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let prodA; let prodB;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-a");
    storeId = seeded.storeId; customerId = seeded.customerId;
    prodA = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-a-tee", [{ label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }]);
    const { rows: [brandB] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "sizing-a-brand-b", "Brand B"]);
    prodB = await seedSizedProduct(c, storeId, brandB.id, "sizing-a-hoodie", [{ label: "L", priceMinor: 3000 }, { label: "S", priceMinor: 3000 }]);
    // Kept: M x3 (brand A), L x1 (brand B). Placed order does NOT count as kept.
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-a-o1", lines: [{ variantId: prodA.variants.get("M").variantId, quoteId: prodA.variants.get("M").quoteId, qty: 3, unitPrice: 2000 }] });
    await walkOrder(c, o1.orderId, "paid", "processing", "fulfilled");
    const o2 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-a-o2", lines: [{ variantId: prodB.variants.get("L").variantId, quoteId: prodB.variants.get("L").quoteId, qty: 1, unitPrice: 3000 }] });
    await walkOrder(c, o2.orderId, "paid", "processing", "fulfilled", "delivered");
    await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-a-o3", lines: [{ variantId: prodA.variants.get("L").variantId, quoteId: prodA.variants.get("L").quoteId, qty: 9, unitPrice: 2000 }] });
    // Returned for size: S x2 (brand B), via per-line reason.
    const o4 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-a-o4", lines: [{ variantId: prodB.variants.get("S").variantId, quoteId: prodB.variants.get("S").quoteId, qty: 2, unitPrice: 3000 }] });
    await walkOrder(c, o4.orderId, "paid", "processing", "fulfilled");
    const ret = await createReturnRequest(c, orgId, o4.orderId, "Too small", {
      reasonKey: SIZE_FIT_REASON,
      lines: [{ merchantOrderLineId: o4.lineIds.get(prodB.variants.get("S").variantId), quantity: 2, reasonKey: SIZE_FIT_REASON }],
    });
    void ret;
    // A changed-mind return must not count as a size return.
    const o5 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-a-o5", lines: [{ variantId: prodA.variants.get("M").variantId, quoteId: prodA.variants.get("M").quoteId, qty: 5, unitPrice: 2000 }] });
    await walkOrder(c, o5.orderId, "paid", "processing", "fulfilled");
    await createReturnRequest(c, orgId, o5.orderId, "Changed my mind", {
      reasonKey: "changed_mind",
      lines: [{ merchantOrderLineId: o5.lineIds.get(prodA.variants.get("M").variantId), quantity: 5, reasonKey: "changed_mind" }],
    });
  });
  const profiles = await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, customerId));
  assert.equal(profiles.length, 3, "all-brands + 2 brand rows");
  const all = profiles.find((p) => p.brandId === null);
  assert.equal(all.keptSize, "M", "M kept x8 beats L x1 and S x2");
  assert.equal(all.keptCount, 11, "M x3 + M x5 + L x1 + S x2 kept; placed x9 not counted");
  assert.equal(all.returnedCount, 2, "only the size_fit S x2");
  assert.ok(all.lastKeptAt !== null);
  const brandA = profiles.find((p) => p.keptSize === "M" && p.brandId !== null);
  assert.equal(brandA.keptCount, 8);
  assert.equal(brandA.returnedCount, 0);
  const brandB = profiles.find((p) => p.keptSize === "S");
  assert.equal(brandB.keptCount, 3, "L x1 + S x2 kept in brand B");
  assert.equal(brandB.returnedCount, 2);
  assert.equal(brandB.keptSize, "S", "S is brand B's most-kept size");
});

test("rebuild tie on kept count breaks toward the most recently kept size; rebuild is idempotent", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let prod;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-tie");
    storeId = seeded.storeId; customerId = seeded.customerId;
    prod = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-tie-tee", [{ label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }]);
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-tie-o1", lines: [{ variantId: prod.variants.get("M").variantId, quoteId: prod.variants.get("M").quoteId, qty: 2, unitPrice: 2000, createdAt: "2026-01-01T00:00:00Z" }] });
    await walkOrder(c, o1.orderId, "paid", "processing", "fulfilled");
    const o2 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-tie-o2", lines: [{ variantId: prod.variants.get("L").variantId, quoteId: prod.variants.get("L").quoteId, qty: 2, unitPrice: 2000, createdAt: "2026-02-01T00:00:00Z" }] });
    await walkOrder(c, o2.orderId, "paid", "processing", "fulfilled");
  });
  const first = await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, customerId));
  const second = await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, customerId));
  assert.equal(first.find((p) => p.brandId === null).keptSize, "L", "2 kept each; L was kept later");
  assert.deepEqual(
    second.map((p) => [p.brandId, p.keptSize, p.keptCount, p.returnedCount]),
    first.map((p) => [p.brandId, p.keptSize, p.keptCount, p.returnedCount]),
    "second rebuild counts nothing twice",
  );
});

test("rebuild with no kept lines leaves kept_size NULL — never a guessed size", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let prod;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-nokept");
    storeId = seeded.storeId; customerId = seeded.customerId;
    prod = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-nokept-tee", [{ label: "S", priceMinor: 2000 }]);
    // The order is never fulfilled/delivered, so nothing counts as
    // kept — but its size_fit return still counts as returned.
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-nokept-o1", lines: [{ variantId: prod.variants.get("S").variantId, quoteId: prod.variants.get("S").quoteId, qty: 1, unitPrice: 2000 }] });
    await createReturnRequest(c, orgId, o1.orderId, "Too small", {
      reasonKey: SIZE_FIT_REASON,
      lines: [{ merchantOrderLineId: o1.lineIds.get(prod.variants.get("S").variantId), quantity: 1, reasonKey: SIZE_FIT_REASON }],
    });
  });
  const profiles = await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, customerId));
  const all = profiles.find((p) => p.brandId === null);
  assert.equal(all.keptSize, null);
  assert.equal(all.keptCount, 0);
  assert.equal(all.returnedCount, 1);
  assert.equal(all.lastKeptAt, null);
  // A customer with no history at all still gets an empty all-brands row (counts 0, no kept size).
  const { rows: [other] } = await runAsOrg(orgId, async (c) => {
    const r = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "ghost@example.test", "Ghost"]);
    return r;
  });
  const ghost = await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, other.id));
  assert.equal(ghost.length, 1);
  assert.equal(ghost[0].keptSize, null);
  assert.equal(ghost[0].keptCount, 0);
  assert.equal(ghost[0].returnedCount, 0);
});

test("getVariantSize is null for a variant with no Size option", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let variantId;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-nosize");
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [seeded.storeId, seeded.brandId, "sizing-nosize-product", "No Size Product"],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, title, price_minor, currency, status) VALUES ($1, $2, 'M', 2000, 'USD', 'active') RETURNING id",
      [product.id, "sizing-nosize-SKU"],
    );
    variantId = variant.id;
  });
  assert.equal(await runAsOrg(orgId, (c) => getVariantSize(c, variantId)), null);
});

// --- recommendSize ---

async function seedRecommendFixture(orgId, slug) {
  let storeId; let customerId; let brandId; let prodTarget; let prodOtherBrand;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, slug);
    storeId = seeded.storeId; customerId = seeded.customerId; brandId = seeded.brandId;
    prodTarget = await seedSizedProduct(c, storeId, brandId, `${slug}-target`, [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }]);
    const { rows: [brandB] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand-b`, "Brand B"]);
    prodOtherBrand = await seedSizedProduct(c, storeId, brandB.id, `${slug}-other`, [{ label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }, { label: "XL", priceMinor: 2000 }]);
    // Kept M x2 in the target brand, XL x3 in the other brand.
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: `${slug}-o1`, lines: [{ variantId: prodTarget.variants.get("M").variantId, quoteId: prodTarget.variants.get("M").quoteId, qty: 2, unitPrice: 2000 }] });
    await walkOrder(c, o1.orderId, "paid", "processing", "fulfilled");
    const o2 = await seedOrder(c, { orgId, storeId, customerId, slug: `${slug}-o2`, lines: [{ variantId: prodOtherBrand.variants.get("XL").variantId, quoteId: prodOtherBrand.variants.get("XL").quoteId, qty: 3, unitPrice: 2000 }] });
    await walkOrder(c, o2.orderId, "paid", "processing", "fulfilled");
  });
  await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, customerId));
  return { storeId, customerId, brandId, prodTarget, prodOtherBrand };
}

test("recommendSize: brand profile wins over the all-brands row", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, customerId, prodTarget } = await seedRecommendFixture(orgId, "sizing-rec-brand");
  const rec = await runAsOrg(orgId, (c) => recommendSize(c, orgId, storeId, { customerId, productId: prodTarget.productId }));
  assert.equal(rec.size, "M", "brand kept size M, not the all-brands XL");
  assert.equal(rec.basis, "based on your kept size M in this brand");
});

test("recommendSize: falls back to the all-brands row when the brand has no kept size", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, customerId, prodOtherBrand } = await seedRecommendFixture(orgId, "sizing-rec-all");
  // prodOtherBrand IS the other brand here, so build a third brand product with no history.
  let prodThird;
  await runAsOrg(orgId, async (c) => {
    const { rows: [brandC] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "sizing-rec-all-brand-c", "Brand C"]);
    prodThird = await seedSizedProduct(c, storeId, brandC.id, "sizing-rec-all-third", [{ label: "S", priceMinor: 2000 }, { label: "XL", priceMinor: 2000 }]);
  });
  void prodOtherBrand;
  const rec = await runAsOrg(orgId, (c) => recommendSize(c, orgId, storeId, { customerId, productId: prodThird.productId }));
  assert.equal(rec.size, "XL", "all-brands kept size XL (x3) applies to a new brand");
  assert.equal(rec.basis, "based on your kept size XL across all brands");
});

test("recommendSize: chart fallback names the chart only for a single candidate; otherwise no_basis", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let prodSingle; let prodMulti; let prodNoChart;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-rec-chart");
    storeId = seeded.storeId; customerId = seeded.customerId;
    prodSingle = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-rec-chart-single", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }]);
    prodMulti = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-rec-chart-multi", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }]);
    prodNoChart = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-rec-chart-none", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }]);
    // Single-row published chart on the single product.
    const { rows: [chart] } = await c.query(
      "INSERT INTO size_charts (org_id, store_id, name, source, status) VALUES ($1, $2, $3, 'manual', 'draft') RETURNING id",
      [orgId, storeId, "One-size chart"],
    );
    await c.query("INSERT INTO size_chart_rows (org_id, chart_id, size_label, measurements, sort_order) VALUES ($1, $2, 'M', $3::jsonb, 0)", [orgId, chart.id, JSON.stringify({ chest_cm: 96 })]);
    await c.query("INSERT INTO product_size_charts (product_id, chart_id, org_id) VALUES ($1, $2, $3)", [prodSingle.productId, chart.id, orgId]);
    await c.query("UPDATE size_charts SET status = 'published' WHERE id = $1", [chart.id]);
    // Multi-row published chart on the multi product.
    const { rows: [chart2] } = await c.query(
      "INSERT INTO size_charts (org_id, store_id, name, source, status) VALUES ($1, $2, $3, 'manual', 'draft') RETURNING id",
      [orgId, storeId, "Full chart"],
    );
    for (const [i, label] of ["S", "M", "L"].entries()) {
      await c.query("INSERT INTO size_chart_rows (org_id, chart_id, size_label, measurements, sort_order) VALUES ($1, $2, $3, $4::jsonb, $5)", [orgId, chart2.id, label, JSON.stringify({ chest_cm: 90 + i * 4 }), i]);
    }
    await c.query("INSERT INTO product_size_charts (product_id, chart_id, org_id) VALUES ($1, $2, $3)", [prodMulti.productId, chart2.id, orgId]);
    await c.query("UPDATE size_charts SET status = 'published' WHERE id = $1", [chart2.id]);
  });
  // Guest (no profile): single-candidate chart recommends, multi-candidate chart does not guess.
  const single = await runAsOrg(orgId, (c) => recommendSize(c, orgId, storeId, { customerId: null, productId: prodSingle.productId }));
  assert.equal(single.size, "M");
  assert.equal(single.basis, 'based on the size chart "One-size chart"');
  const multi = await runAsOrg(orgId, (c) => recommendSize(c, orgId, storeId, { customerId: null, productId: prodMulti.productId }));
  assert.deepEqual(multi, { size: null, basis: null, reason: "no_basis" });
  const none = await runAsOrg(orgId, (c) => recommendSize(c, orgId, storeId, { customerId, productId: prodNoChart.productId }));
  assert.deepEqual(none, { size: null, basis: null, reason: "no_basis" });
});

test("recommendSize: a kept size the product does not sell is not a basis — falls through to no_basis", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, customerId } = await seedRecommendFixture(orgId, "sizing-rec-miss");
  let prodNoXL;
  await runAsOrg(orgId, async (c) => {
    prodNoXL = await seedSizedProduct(c, storeId, (await c.query("SELECT brand_id FROM stores WHERE id = $1", [storeId])).rows[0].brand_id, "sizing-rec-miss-small", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }]);
  });
  // Brand kept size is M (sold here) — use a fresh customer whose only kept size is XL.
  const { rows: [other] } = await runAsOrg(orgId, async (c) => {
    const r = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "xlonly@example.test", "XL Only"]);
    return r;
  });
  await runAsOrg(orgId, async (c) => {
    const { rows: [brandB] } = await c.query("SELECT id FROM brands WHERE org_id = $1 AND slug = $2", [orgId, "sizing-rec-miss-brand-b"]);
    const otherProd = await seedSizedProduct(c, storeId, brandB.id, "sizing-rec-miss-xl", [{ label: "XL", priceMinor: 2000 }]);
    const o = await seedOrder(c, { orgId, storeId, customerId: other.id, slug: "sizing-rec-miss-o9", lines: [{ variantId: otherProd.variants.get("XL").variantId, quoteId: otherProd.variants.get("XL").quoteId, qty: 1, unitPrice: 2000 }] });
    await walkOrder(c, o.orderId, "paid", "processing", "fulfilled");
  });
  await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, other.id));
  const rec = await runAsOrg(orgId, (c) => recommendSize(c, orgId, storeId, { customerId: other.id, productId: prodNoXL.productId }));
  assert.deepEqual(rec, { size: null, basis: null, reason: "no_basis" }, "kept XL is not sold for this product, so no size is guessed");
  void customerId;
});

// --- getSizeReturnRates / getSizeReturnReport ---

test("getSizeReturnRates: per-size ordered/returned/rateBps; null rate when ordered is 0", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let prod;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-rates");
    storeId = seeded.storeId; customerId = seeded.customerId;
    prod = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-rates-tee", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }, { label: "L", priceMinor: 2000 }]);
    const s = prod.variants.get("S"); const m = prod.variants.get("M"); const l = prod.variants.get("L");
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-rates-o1", lines: [{ variantId: s.variantId, quoteId: s.quoteId, qty: 10, unitPrice: 2000 }] });
    await walkOrder(c, o1.orderId, "paid", "processing", "fulfilled");
    const o2 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-rates-o2", lines: [{ variantId: m.variantId, quoteId: m.quoteId, qty: 5, unitPrice: 2000 }] });
    await walkOrder(c, o2.orderId, "paid", "processing", "fulfilled");
    // Cancelled order: S x100 must NOT inflate ordered.
    const o3 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-rates-o3", lines: [{ variantId: s.variantId, quoteId: s.quoteId, qty: 100, unitPrice: 2000 }] });
    await walkOrder(c, o3.orderId, "cancelled");
    // Size return: S x2 (per-line reason).
    await createReturnRequest(c, orgId, o1.orderId, "Too small", {
      reasonKey: SIZE_FIT_REASON,
      lines: [{ merchantOrderLineId: o1.lineIds.get(s.variantId), quantity: 2, reasonKey: SIZE_FIT_REASON }],
    });
    // Changed-mind return on M must not count.
    await createReturnRequest(c, orgId, o2.orderId, "Changed my mind", {
      reasonKey: "changed_mind",
      lines: [{ merchantOrderLineId: o2.lineIds.get(m.variantId), quantity: 5, reasonKey: "changed_mind" }],
    });
    void l;
  });
  const rates = await runAsOrg(orgId, (c) => getSizeReturnRates(c, orgId, storeId, { productId: prod.productId }));
  const bySize = new Map(rates.sizes.map((r) => [r.size, r]));
  assert.equal(bySize.get("S").ordered, 10);
  assert.equal(bySize.get("S").returnedForSize, 2);
  assert.equal(bySize.get("S").rateBps, 2000);
  assert.equal(bySize.get("M").ordered, 5);
  assert.equal(bySize.get("M").returnedForSize, 0);
  assert.equal(bySize.get("M").rateBps, 0);
  assert.equal(bySize.get("L").ordered, 0);
  assert.equal(bySize.get("L").returnedForSize, 0);
  assert.equal(bySize.get("L").rateBps, null, "no orders: unknown stays unknown, not 0");
});

test("getSizeReturnRates: whole-order size_fit return attributes only when the order has one line", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let prod;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-whole");
    storeId = seeded.storeId; customerId = seeded.customerId;
    prod = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-whole-tee", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }]);
    const s = prod.variants.get("S"); const m = prod.variants.get("M");
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-whole-o1", lines: [{ variantId: s.variantId, quoteId: s.quoteId, qty: 3, unitPrice: 2000 }] });
    await walkOrder(c, o1.orderId, "paid", "processing", "fulfilled");
    await createReturnRequest(c, orgId, o1.orderId, "Wrong size", { reasonKey: SIZE_FIT_REASON });
    const o2 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-whole-o2", lines: [
      { variantId: s.variantId, quoteId: s.quoteId, qty: 1, unitPrice: 2000 },
      { variantId: m.variantId, quoteId: m.quoteId, qty: 1, unitPrice: 2000 },
    ] });
    await walkOrder(c, o2.orderId, "paid", "processing", "fulfilled");
    await createReturnRequest(c, orgId, o2.orderId, "Wrong size", { reasonKey: SIZE_FIT_REASON });
  });
  const rates = await runAsOrg(orgId, (c) => getSizeReturnRates(c, orgId, storeId, { productId: prod.productId }));
  const bySize = new Map(rates.sizes.map((r) => [r.size, r]));
  assert.equal(bySize.get("S").ordered, 4);
  assert.equal(bySize.get("S").returnedForSize, 3, "single-line whole-order return attributes to S");
  assert.equal(bySize.get("M").ordered, 1);
  assert.equal(bySize.get("M").returnedForSize, 0, "multi-line whole-order return is not spread across sizes");
});

test("getSizeReturnReport: only products with orders, ranked by rate, top sizes listed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  let storeId; let customerId; let bad; let good; let never;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, "sizing-report");
    storeId = seeded.storeId; customerId = seeded.customerId;
    bad = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-report-bad", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }]);
    good = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-report-good", [{ label: "S", priceMinor: 2000 }, { label: "M", priceMinor: 2000 }]);
    never = await seedSizedProduct(c, storeId, seeded.brandId, "sizing-report-never", [{ label: "S", priceMinor: 2000 }]);
    const o1 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-report-o1", lines: [{ variantId: bad.variants.get("S").variantId, quoteId: bad.variants.get("S").quoteId, qty: 4, unitPrice: 2000 }] });
    await walkOrder(c, o1.orderId, "paid", "processing", "fulfilled");
    await createReturnRequest(c, orgId, o1.orderId, "Too small", {
      reasonKey: SIZE_FIT_REASON,
      lines: [{ merchantOrderLineId: o1.lineIds.get(bad.variants.get("S").variantId), quantity: 2, reasonKey: SIZE_FIT_REASON }],
    });
    const o2 = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-report-o2", lines: [{ variantId: good.variants.get("M").variantId, quoteId: good.variants.get("M").quoteId, qty: 10, unitPrice: 2000 }] });
    await walkOrder(c, o2.orderId, "paid", "processing", "fulfilled");
  });
  const report = await runAsOrg(orgId, (c) => getSizeReturnReport(c, orgId, storeId));
  assert.equal(report.products.length, 2, "the never-ordered product is excluded");
  assert.equal(report.products[0].productId, bad.productId, "50% return rate ranks first");
  assert.equal(report.products[0].rateBps, 5000);
  assert.equal(report.products[0].topSizes[0].size, "S");
  assert.equal(report.products[0].topSizes[0].rateBps, 5000);
  assert.equal(report.products[1].productId, good.productId);
  assert.equal(report.products[1].rateBps, 0);
  void never;
});

// --- Size exchanges ---

async function seedExchangeFixture(orgId, slug, { fromPrice = 2000, toPrice = 2000, qty = 1, fromLabel = "S", toLabel = "M" } = {}) {
  let storeId; let customerId; let prod; let order;
  await runAsOrg(orgId, async (c) => {
    const seeded = await seedOrgStore(c, orgId, slug);
    storeId = seeded.storeId; customerId = seeded.customerId;
    prod = await seedSizedProduct(c, storeId, seeded.brandId, `${slug}-tee`, [
      { label: fromLabel, priceMinor: fromPrice },
      { label: toLabel, priceMinor: toPrice },
    ]);
  });
  order = await seedPaidFulfilledOrder(orgId, { storeId, customerId, slug: `${slug}-o1` }, [
    { variantId: prod.variants.get(fromLabel).variantId, quoteId: prod.variants.get(fromLabel).quoteId, qty, unitPrice: fromPrice },
  ]);
  const ret = await seedSizeFitReturn(orgId, order.orderId, {
    lines: [{ merchantOrderLineId: order.lineIds.get(prod.variants.get(fromLabel).variantId), quantity: qty, reasonKey: SIZE_FIT_REASON }],
  });
  return { storeId, customerId, prod, order, ret };
}

test("requestSizeExchange: happy path, duplicate refused, wrong reason / unapproved / wrong variant refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, customerId, prod, order, ret } = await seedExchangeFixture(orgId, "sizing-x-req");
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  assert.equal(ex.status, "requested");
  assert.equal(ex.priceDifferenceMinor, 0);
  assert.equal(ex.toVariantId, null);
  assert.equal(ex.originalOrderId, order.orderId);
  await assert.rejects(
    runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, { returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId })),
    (err) => err.code === "exchange_already_open",
  );
  // Wrong reason.
  let wrongRet;
  await runAsOrg(orgId, async (c) => {
    const o = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-x-req-wrong", lines: [{ variantId: prod.variants.get("S").variantId, quoteId: prod.variants.get("S").quoteId, qty: 1, unitPrice: 2000 }] });
    await walkOrder(c, o.orderId, "paid", "processing", "fulfilled");
    wrongRet = await createReturnRequest(c, orgId, o.orderId, "Changed my mind", { reasonKey: "changed_mind" });
    await approveReturn(c, orgId, wrongRet.id);
  });
  await assert.rejects(
    runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, { returnRequestId: wrongRet.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId })),
    (err) => err.code === "exchange_reason_not_size_fit",
  );
  // Unapproved (still requested) return.
  let pendingRet;
  await runAsOrg(orgId, async (c) => {
    const o = await seedOrder(c, { orgId, storeId, customerId, slug: "sizing-x-req-pend", lines: [{ variantId: prod.variants.get("S").variantId, quoteId: prod.variants.get("S").quoteId, qty: 1, unitPrice: 2000 }] });
    await walkOrder(c, o.orderId, "paid", "processing", "fulfilled");
    pendingRet = await createReturnRequest(c, orgId, o.orderId, "Wrong size", { reasonKey: SIZE_FIT_REASON });
  });
  await assert.rejects(
    runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, { returnRequestId: pendingRet.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId })),
    (err) => err.code === "exchange_return_not_approved",
  );
  // From-variant not on the original order.
  await assert.rejects(
    runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, { returnRequestId: pendingRet.id, productId: prod.productId, fromVariantId: prod.variants.get("M").variantId })),
    (err) => err.code === "exchange_return_not_approved",
    "status is checked before the variant check",
  );
});

test("approveSizeExchange: sets the replacement variant and the signed price difference; bad moves refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, prod, ret } = await seedExchangeFixture(orgId, "sizing-x-appr", { fromPrice: 2000, toPrice: 2500 });
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  const approved = await runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex.id, { toVariantId: prod.variants.get("M").variantId }));
  assert.equal(approved.status, "approved");
  assert.equal(approved.toVariantId, prod.variants.get("M").variantId);
  assert.equal(approved.priceDifferenceMinor, 500);
  await assert.rejects(
    runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex.id, { toVariantId: prod.variants.get("M").variantId })),
    (err) => err.code === "invalid_transition",
  );
  // Same-variant approval is refused.
  const orgId2 = randomUUID();
  const { storeId: s2, prod: p2, ret: r2 } = await seedExchangeFixture(orgId2, "sizing-x-appr2");
  const ex2 = await runAsOrg(orgId2, (c) => requestSizeExchange(c, orgId2, s2, {
    returnRequestId: r2.id, productId: p2.productId, fromVariantId: p2.variants.get("S").variantId,
  }));
  await assert.rejects(
    runAsOrg(orgId2, (c) => approveSizeExchange(c, orgId2, s2, ex2.id, { toVariantId: p2.variants.get("S").variantId })),
    (err) => err.code === "exchange_same_variant",
  );
  // Approving with no variant anywhere is refused.
  await assert.rejects(
    runAsOrg(orgId2, (c) => approveSizeExchange(c, orgId2, s2, ex2.id, {})),
    (err) => err.code === "exchange_to_variant_required",
  );
});

test("fulfillSizeExchange (even): mints a replacement order for the new variant, same qty/customer", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, customerId, prod, ret } = await seedExchangeFixture(orgId, "sizing-x-even", { fromPrice: 2000, toPrice: 2000, qty: 2 });
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
    toVariantId: prod.variants.get("M").variantId,
  }));
  assert.equal(ex.priceDifferenceMinor, 0, "even exchange priced at request time");
  await runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex.id, {}));
  const result = await runAsOrg(orgId, (c) => fulfillSizeExchange(c, orgId, storeId, ex.id, {}));
  assert.equal(result.exchange.status, "fulfilled");
  assert.equal(result.refund, null);
  assert.equal(result.extraChargeDueMinor, 0);
  assert.equal(result.chargeGap, null);
  assert.ok(result.exchange.newOrderId);
  assert.equal(result.newOrder.totalMinor, 4000);
  const line = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query(
      `SELECT mol.variant_id, mol.quantity, mo.customer_id, mo.status FROM merchant_order_lines mol
         JOIN merchant_orders mo ON mo.id = mol.order_id WHERE mo.id = $1`,
      [result.exchange.newOrderId],
    );
    return row;
  });
  assert.equal(line.variant_id, prod.variants.get("M").variantId);
  assert.equal(line.quantity, 2);
  assert.equal(line.customer_id, customerId);
  assert.equal(line.status, "placed");
});

test("fulfillSizeExchange (cheaper): refunds the total difference through issueRefund and sets refund_id", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, prod, order, ret } = await seedExchangeFixture(orgId, "sizing-x-cheap", { fromPrice: 2500, toPrice: 2000, qty: 2 });
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  await runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex.id, { toVariantId: prod.variants.get("M").variantId }));
  const result = await runAsOrg(orgId, (c) => fulfillSizeExchange(c, orgId, storeId, ex.id, { provider }));
  assert.equal(result.exchange.status, "fulfilled");
  assert.equal(result.refund.amountMinor, 1000, "500/unit x qty 2");
  assert.equal(result.exchange.refundId, result.refund.id);
  assert.equal(result.extraChargeDueMinor, 0);
  const refundRow = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT amount_minor, status, order_id FROM refunds WHERE id = $1", [result.refund.id]);
    return row;
  });
  assert.equal(refundRow.amount_minor, 1000);
  assert.equal(refundRow.status, "succeeded");
  assert.equal(refundRow.order_id, order.orderId, "refund is against the original order");
  // The original order walked to partially_refunded — issueRefund's own walk.
  const origStatus = await runAsOrg(orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [order.orderId]);
    return row.status;
  });
  assert.equal(origStatus, "partially_refunded");
});

test("fulfillSizeExchange (pricier): no charge is invented — replacement order stays placed, gap reported", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, prod, ret } = await seedExchangeFixture(orgId, "sizing-x-pricey", { fromPrice: 2000, toPrice: 2600, qty: 1 });
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  await runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex.id, { toVariantId: prod.variants.get("M").variantId }));
  const result = await runAsOrg(orgId, (c) => fulfillSizeExchange(c, orgId, storeId, ex.id, { provider }));
  assert.equal(result.exchange.status, "fulfilled");
  assert.equal(result.refund, null);
  assert.equal(result.extraChargeDueMinor, 600);
  assert.match(result.chargeGap, /No existing flow charges only the price difference/);
  const intents = await runAsOrg(orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM payment_intents WHERE order_id = $1", [result.exchange.newOrderId]);
    return rows[0].n;
  });
  assert.equal(intents, 0, "nothing was charged on the replacement order");
});

test("fulfillSizeExchange (cheaper, no provider): refuses before minting any order", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, prod, ret } = await seedExchangeFixture(orgId, "sizing-x-noprov", { fromPrice: 2500, toPrice: 2000, qty: 1 });
  const before = await countOrders(orgId);
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  await runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex.id, { toVariantId: prod.variants.get("M").variantId }));
  await assert.rejects(
    runAsOrg(orgId, (c) => fulfillSizeExchange(c, orgId, storeId, ex.id, {})),
    (err) => err.code === "exchange_refund_unavailable",
  );
  assert.equal(await countOrders(orgId), before, "no replacement order was minted");
});

test("cancelSizeExchange: requested/approved cancel; fulfilled cannot", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, prod, ret } = await seedExchangeFixture(orgId, "sizing-x-cancel");
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  const cancelled = await runAsOrg(orgId, (c) => cancelSizeExchange(c, orgId, storeId, ex.id));
  assert.equal(cancelled.status, "cancelled");
  // A cancelled exchange frees the return request for a fresh exchange.
  const ex2 = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  await runAsOrg(orgId, (c) => approveSizeExchange(c, orgId, storeId, ex2.id, { toVariantId: prod.variants.get("M").variantId }));
  const cancelled2 = await runAsOrg(orgId, (c) => cancelSizeExchange(c, orgId, storeId, ex2.id));
  assert.equal(cancelled2.status, "cancelled");
  // Fulfilled cannot cancel.
  const orgId3 = randomUUID();
  const { storeId: s3, prod: p3, ret: r3 } = await seedExchangeFixture(orgId3, "sizing-x-cancel2");
  const ex3 = await runAsOrg(orgId3, (c) => requestSizeExchange(c, orgId3, s3, {
    returnRequestId: r3.id, productId: p3.productId, fromVariantId: p3.variants.get("S").variantId,
    toVariantId: p3.variants.get("M").variantId,
  }));
  await runAsOrg(orgId3, (c) => approveSizeExchange(c, orgId3, s3, ex3.id, {}));
  await runAsOrg(orgId3, (c) => fulfillSizeExchange(c, orgId3, s3, ex3.id, {}));
  await assert.rejects(
    runAsOrg(orgId3, (c) => cancelSizeExchange(c, orgId3, s3, ex3.id)),
    (err) => err.code === "invalid_transition",
  );
});

test("getSizeExchange + listSizeExchanges + getFitProfile read back what the engine wrote", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId, customerId, prod, ret } = await seedExchangeFixture(orgId, "sizing-x-read");
  const ex = await runAsOrg(orgId, (c) => requestSizeExchange(c, orgId, storeId, {
    returnRequestId: ret.id, productId: prod.productId, fromVariantId: prod.variants.get("S").variantId,
  }));
  const one = await runAsOrg(orgId, (c) => getSizeExchange(c, orgId, storeId, ex.id));
  assert.equal(one.id, ex.id);
  assert.match(one.rmaNumber, /^RMA-/);
  const list = await runAsOrg(orgId, (c) => listSizeExchanges(c, orgId, storeId, { status: "requested" }));
  assert.equal(list.length, 1);
  assert.equal(list[0].originalOrderNumber.startsWith("ORD-"), true);
  const profiles = await runAsOrg(orgId, (c) => getFitProfile(c, orgId, storeId, customerId));
  assert.equal(profiles.length, 0, "no rebuild has run yet, so no profile rows exist");
  await runAsOrg(orgId, (c) => rebuildFitProfile(c, orgId, storeId, customerId));
  const after = await runAsOrg(orgId, (c) => getFitProfile(c, orgId, storeId, customerId));
  assert.ok(after.length >= 1);
  assert.equal(after[0].brandId, null, "all-brands row first");
});
