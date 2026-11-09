// Real-Postgres tests for the Wave 0067 (Builder B) curated
// boxes engine: box create/activate/archive, member-variant
// validation, box subscriptions via the d2c machine, and box
// purchase through the normal storefront cart.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67b
import test from "node:test";
import assert from "node:assert/strict";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  createBox,
  getBox,
  activateBox,
  archiveBox,
  listBoxes,
  subscribeToBox,
} from "./curated-boxes.mjs";
import { createGuestCart, addToCart, getCartDetail } from "../../../apps/storefront/src/cart.mjs";
import { runSubscriptionCharges } from "./d2c.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";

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

async function seedProduct(orgId, storeId, brandId, slug, price = 1999) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandId, `${slug}-widget`, `${slug} Widget`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`, price],
    );
    return { product, variant };
  });
}

async function seedCustomer(orgId, slug) {
  return runAsOrg(orgId, async (c) => {
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}@example.com`, `${slug} Customer`],
    );
    return customer;
  });
}

test("curated boxes: migration 0067 tables exist and state total is 825", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT COUNT(*)::int AS n FROM state_transitions",
  );
  assert.equal(rows[0].n, 825);
  const { rows: tables } = await ctx.app.query(
    "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'curated_boxes' GROUP BY table_name",
  );
  assert.equal(tables.length, 1);
});

test("curated boxes: create validates product, members and cadence; duplicate product refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = "11111111-1111-4111-8111-111111111111";
  const { brand, store } = await seedStore(orgId, "box-a");
  const a = await seedProduct(orgId, store.id, brand.id, "box-a-one", 1500);
  const b = await seedProduct(orgId, store.id, brand.id, "box-a-two", 2500);
  const other = await seedStore("22222222-2222-4222-8222-222222222222", "box-a-other");
  const foreign = await seedProduct(other.brand ? "22222222-2222-4222-8222-222222222222" : orgId, other.store.id, other.brand.id, "box-a-foreign", 999);

  const box = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: a.product.id,
    memberVariantIds: [a.variant.id, b.variant.id],
    boxPriceMinor: 3499, subscribable: true, cadence: "monthly",
  }));
  assert.equal(box.status, "draft");
  assert.equal(box.boxPriceMinor, 3499);
  assert.deepEqual(box.memberVariantIds, [a.variant.id, b.variant.id]);
  assert.equal(box.subscribable, true);
  assert.equal(box.cadence, "monthly");

  await assert.rejects(
    runAsOrg(orgId, (c) => createBox(c, orgId, {
      storeId: store.id, productId: b.product.id, memberVariantIds: [a.variant.id],
      boxPriceMinor: 100, subscribable: true, cadence: null,
    })),
    (err) => err.code === "box_cadence_required",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createBox(c, orgId, {
      storeId: store.id, productId: b.product.id, memberVariantIds: [a.variant.id],
      boxPriceMinor: 100, subscribable: false, cadence: "monthly",
    })),
    (err) => err.code === "box_cadence_requires_subscribable",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createBox(c, orgId, {
      storeId: store.id, productId: b.product.id, memberVariantIds: [foreign.variant.id],
      boxPriceMinor: 100,
    })),
    (err) => err.code === "box_member_variant_not_found",
  );
  await assert.rejects(
    runAsOrg(orgId, (c) => createBox(c, orgId, {
      storeId: store.id, productId: a.product.id, memberVariantIds: [a.variant.id],
      boxPriceMinor: 100,
    })),
    (err) => err.code === "box_already_exists",
  );
});

test("curated boxes: draft -> active -> archived, archived is terminal", { skip: !hasDb && skipReason }, async () => {
  const orgId = "33333333-3333-4333-8333-333333333333";
  const { brand, store } = await seedStore(orgId, "box-b");
  const a = await seedProduct(orgId, store.id, brand.id, "box-b-one");
  const box = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: a.product.id, memberVariantIds: [a.variant.id], boxPriceMinor: 1999,
  }));
  assert.equal((await runAsOrg(orgId, (c) => activateBox(c, orgId, box.id))).status, "active");
  assert.equal((await runAsOrg(orgId, (c) => activateBox(c, orgId, box.id))).status, "active");
  assert.equal((await runAsOrg(orgId, (c) => archiveBox(c, orgId, box.id))).status, "archived");
  await assert.rejects(
    runAsOrg(orgId, (c) => activateBox(c, orgId, box.id)),
    (err) => err.code === "invalid_transition",
  );
  const second = await seedProduct(orgId, store.id, brand.id, "box-b-two");
  const draft = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: second.product.id,
    memberVariantIds: [a.variant.id], boxPriceMinor: 999,
  }));
  assert.equal((await runAsOrg(orgId, (c) => archiveBox(c, orgId, draft.id))).status, "archived");
  assert.deepEqual(
    (await runAsOrg(orgId, (c) => listBoxes(c, orgId, store.id, { status: "archived" }))).map((b) => b.id).sort(),
    [box.id, draft.id].sort(),
  );
});

test("curated boxes: RLS isolation — another org cannot see the box", { skip: !hasDb && skipReason }, async () => {
  const orgId = "44444444-4444-4444-8444-444444444444";
  const otherOrg = "55555555-5555-4555-8555-555555555555";
  const { brand, store } = await seedStore(orgId, "box-c");
  const other = await seedStore(otherOrg, "box-c-other");
  const a = await seedProduct(orgId, store.id, brand.id, "box-c-one");
  const box = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: a.product.id, memberVariantIds: [a.variant.id], boxPriceMinor: 1999,
  }));
  await assert.rejects(
    runAsOrg(otherOrg, (c) => getBox(c, otherOrg, box.id)),
    (err) => err.code === "box_not_found",
  );
  assert.equal((await runAsOrg(otherOrg, (c) => listBoxes(c, otherOrg, other.store.id, {}))).length, 0);
});

test("curated boxes: subscribe needs active + subscribable; creates a box subscription row", { skip: !hasDb && skipReason }, async () => {
  const orgId = "66666666-6666-4666-8666-666666666666";
  const { brand, store } = await seedStore(orgId, "box-d");
  const a = await seedProduct(orgId, store.id, brand.id, "box-d-one");
  const customer = await seedCustomer(orgId, "box-d-cust");
  const box = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: a.product.id, memberVariantIds: [a.variant.id],
    boxPriceMinor: 2999, subscribable: true, cadence: "quarterly",
  }));
  await assert.rejects(
    runAsOrg(orgId, (c) => subscribeToBox(c, orgId, store.id, customer.id, box.id)),
    (err) => err.code === "box_not_active",
  );
  const plainProduct = await seedProduct(orgId, store.id, brand.id, "box-d-two");
  const plain = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: plainProduct.product.id,
    memberVariantIds: [a.variant.id], boxPriceMinor: 999,
  }));
  await runAsOrg(orgId, (c) => activateBox(c, orgId, plain.id));
  await assert.rejects(
    runAsOrg(orgId, (c) => subscribeToBox(c, orgId, store.id, customer.id, plain.id)),
    (err) => err.code === "box_not_subscribable",
  );
  await runAsOrg(orgId, (c) => activateBox(c, orgId, box.id));
  const sub = await runAsOrg(orgId, (c) => subscribeToBox(c, orgId, store.id, customer.id, box.id, { quantity: 2 }));
  assert.equal(sub.status, "active");
  assert.equal(sub.interval, "quarterly");
  assert.equal(sub.curatedBoxId, box.id);
  assert.equal(sub.variantId, null);
  assert.equal(sub.boxPriceMinor, 2999);
  assert.equal(sub.quantity, 2);
  const { rows } = await runAsOrg(orgId, (c) => c.query(
    "SELECT variant_id, curated_box_id, status FROM d2c_subscriptions WHERE id = $1", [sub.id],
  ));
  assert.equal(rows[0].variant_id, null);
  assert.equal(rows[0].curated_box_id, box.id);
  assert.equal(rows[0].status, "active");
});

test("curated boxes: a box product is purchasable through the normal cart", { skip: !hasDb && skipReason }, async () => {
  const orgId = "77777777-7777-4777-8777-777777777777";
  const { brand, store } = await seedStore(orgId, "box-e");
  const boxProduct = await seedProduct(orgId, store.id, brand.id, "box-e-box", 4999);
  const member = await seedProduct(orgId, store.id, brand.id, "box-e-member", 1200);
  const box = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: boxProduct.product.id, memberVariantIds: [member.variant.id],
    boxPriceMinor: 4999,
  }));
  await runAsOrg(orgId, (c) => activateBox(c, orgId, box.id));
  const detail = await runAsOrg(orgId, async (c) => {
    const { cart } = await createGuestCart(c, store.id, "USD", orgId);
    await addToCart(c, cart, boxProduct.variant.id, 1, orgId);
    return getCartDetail(c, cart.id);
  });
  assert.equal(detail.lines.length, 1);
  assert.equal(detail.lines[0].product_id, boxProduct.product.id);
  assert.equal(detail.lines[0].unit_price_minor, 4999);
  assert.equal(detail.total_minor, 4999);
});

test("curated boxes: a box subscription charges the merchant-set box price through the test PSP", { skip: !hasDb && skipReason }, async () => {
  const orgId = "88888888-8888-4888-8888-888888888888";
  const { brand, store } = await seedStore(orgId, "box-f");
  const boxProduct = await seedProduct(orgId, store.id, brand.id, "box-f-box", 4999);
  const member = await seedProduct(orgId, store.id, brand.id, "box-f-member", 1200);
  const customer = await seedCustomer(orgId, "box-f-cust");
  const box = await runAsOrg(orgId, (c) => createBox(c, orgId, {
    storeId: store.id, productId: boxProduct.product.id, memberVariantIds: [member.variant.id],
    boxPriceMinor: 2999, subscribable: true, cadence: "monthly",
  }));
  await runAsOrg(orgId, (c) => activateBox(c, orgId, box.id));
  const sub = await runAsOrg(orgId, (c) => subscribeToBox(c, orgId, store.id, customer.id, box.id, { quantity: 1 }));
  const provider = createTestProvider({ webhookSecret: "box-f-secret" });
  // Not due yet: nothing charges.
  const early = await runAsOrg(orgId, async (c) => runSubscriptionCharges(c, orgId, { provider }));
  assert.equal(early.length, 0);
  await runAsOrg(orgId, async (c) => c.query("UPDATE d2c_subscriptions SET next_charge_date = CURRENT_DATE WHERE id = $1", [sub.id]));
  const charged = await runAsOrg(orgId, async (c) => runSubscriptionCharges(c, orgId, { provider }));
  assert.equal(charged.length, 1);
  assert.equal(charged[0].status, "charged");
  assert.equal(Number(charged[0].chargedMinor), 2999, "the merchant-set box price, not the variant price (4999)");
  const { rows: [order] } = await runAsOrg(orgId, async (c) => c.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [charged[0].orderId]));
  assert.equal(order.status, "paid");
  assert.equal(order.total_minor, 2999);
  const { rows: [line] } = await runAsOrg(orgId, async (c) => c.query("SELECT variant_id, unit_price_minor FROM merchant_order_lines WHERE order_id = $1", [charged[0].orderId]));
  assert.equal(line.variant_id, boxProduct.variant.id, "the order line is the box product variant");
  assert.equal(line.unit_price_minor, 2999);
});
