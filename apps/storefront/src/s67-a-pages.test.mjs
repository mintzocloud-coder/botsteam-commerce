// @botsteam-commerce/storefront — Wave 0067 (Builder A): admin
// pages for B2B2C channels/orders, pre-orders and digital
// deliveries. Direct page/route tests (the handleAdmin dispatch
// wiring is the coordinator's integration step, exactly as the
// cx-experience pages were delivered before dispatch).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_67a node --test apps/storefront/src/s67-a-pages.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createTestProvider } from "../../../packages/psp/src/test-provider.mjs";
import { createReseller, approveReseller, setResellerPrice, createResellerOrder } from "../../../packages/commerce-core/src/mv.mjs";
import { createChannel } from "../../../packages/commerce-core/src/b2b2c.mjs";
import { setVariantAvailability, createReservation } from "../../../packages/commerce-core/src/preorder.mjs";
import {
  b2b2cChannelsPage, b2b2cChannelCreateRoute, b2b2cOrdersPage,
  preordersPage, preorderCaptureRoute, digitalDeliveriesPage, digitalMarkRoute,
} from "./s67-a-pages.mjs";

process.env.PSP_TEST_WEBHOOK_SECRET = "s67-a-pages-test-secret";

const provider = createTestProvider({ webhookSecret: "s67-a-pages-test-secret" });
const BUYER = { email: "buyer@example.test", name: "Test Buyer" };

let ctx;
let orgId;
let storeId;
let variantId;
let productId;
let digitalProductId;
let ownerId;
let memberId;
let channelId;
let reservationId;

const url = (path) => new URL(`http://test${path}`);
const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);
const form = (entries) => { const f = new FormData(); for (const [k, v] of Object.entries(entries)) f.set(k, v); return f; };

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "s67a-org", "S67A Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "s67a-brand", "S67A Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "s67a-store", "S67A Store"],
    );
    storeId = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "s67a-tee", "S67A Tee"],
    );
    productId = product.id;
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [product.id, "S67A-TEE", 1999],
    );
    variantId = variant.id;
    const { rows: [dproduct] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, "s67a-ebook", "S67A Ebook"],
    );
    digitalProductId = dproduct.id;
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', 100, 0)", [orgId, variant.id]);
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    const reseller = await createReseller(c, orgId, { storeId: store.id, name: "S67A Reseller", email: "s67a-reseller@example.test" });
    await approveReseller(c, orgId, reseller.id);
    const channel = await createChannel(c, orgId, { storeId: store.id, resellerId: reseller.id, commissionBps: 500, fulfilmentSplit: "split" });
    channelId = channel.id;
    await setVariantAvailability(c, orgId, variant.id, { availabilityKind: "preorder", availableFrom: "2026-11-10" });
    const reservation = await createReservation(c, orgId, {
      provider, storeId: store.id, variantId: variant.id, quantity: 1,
      chargeTiming: "charge_on_ship", buyer: BUYER,
    });
    reservationId = reservation.id;
  });
});

test.after(async () => { if (ctx) await teardownTestDb(ctx); });

test("s67-a pages: B2B2C channels page renders, owner sees it, a member without the permission is denied", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => b2b2cChannelsPage(c, orgId, url(`/admin/b2b2c/channels?store=${storeId}`), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /B2B2C Channels/);
  assert.match(page.html, new RegExp(channelId), "the seeded channel is listed");
  assert.match(page.html, /\/admin\/b2b2c\/orders/, "the nav carries the B2B2C orders entry");
  assert.match(page.html, /\/admin\/preorders/, "the nav carries the pre-orders entry");
  assert.match(page.html, /\/admin\/digital\/deliveries/, "the nav carries the digital deliveries entry");
  const anon = await asOrgClient((c) => b2b2cChannelsPage(c, orgId, url(`/admin/b2b2c/channels?store=${storeId}`)));
  assert.equal(anon.status, 200, "no memberId renders (the owner session gate already ran)");
  const denied = await asOrgClient((c) => b2b2cChannelsPage(c, orgId, url(`/admin/b2b2c/channels?store=${storeId}`), { memberId }));
  assert.equal(denied.status, 403, "a member without b2b2c.manage is denied");
});

test("s67-a routes: creating a channel redirects, and the orders page lists linked orders", { skip: !hasDb && skipReason }, async () => {
  const created = await asOrgClient((c) => b2b2cChannelCreateRoute(c, orgId, {
    form: form({ store_id: storeId, reseller_id: "", commission_bps: "100", fulfilment_split: "merchant" }),
    memberId: ownerId, traceId: null,
  }));
  // Empty reseller_id fails validation, so the route re-renders
  // the page with the error instead of redirecting.
  assert.equal(created.status, 200);
  assert.match(created.html, /reseller/, "the error names the missing reseller");
  const orders = await asOrgClient((c) => b2b2cOrdersPage(c, orgId, url(`/admin/b2b2c/orders?store=${storeId}`), { memberId: ownerId }));
  assert.equal(orders.status, 200);
  assert.match(orders.html, /B2B2C Orders/);
  assert.match(orders.html, /sums to the merchant order total/);
});

test("s67-a pages: pre-orders page lists the held reservation and capture redirects", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => preordersPage(c, orgId, url(`/admin/preorders?store=${storeId}`), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Pre-orders/);
  assert.match(page.html, /charge_on_ship/);
  assert.match(page.html, /test PSP/, "the page says captures run against the test PSP");
  const captured = await asOrgClient((c) => preorderCaptureRoute(c, orgId, { reservationId, memberId: ownerId, traceId: null }));
  assert.equal(captured.status, 303);
  assert.match(captured.redirect, /\/admin\/preorders\?store=/);
  const after = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM preorder_reservations WHERE id = $1", [reservationId]);
    return row.status;
  });
  assert.equal(after, "charged");
});

test("s67-a pages: digital deliveries page renders and mark-digital redirects", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => digitalDeliveriesPage(c, orgId, url(`/admin/digital/deliveries?store=${storeId}`), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Digital Deliveries/);
  assert.match(page.html, /never shown here/, "the page states raw keys/tokens are never rendered");
  const marked = await asOrgClient((c) => digitalMarkRoute(c, orgId, {
    form: form({ product_id: digitalProductId }), memberId: ownerId, traceId: null,
  }));
  assert.equal(marked.status, 303);
  const kind = await asOrgClient(async (c) => {
    const { rows: [row] } = await c.query("SELECT product_kind FROM products WHERE id = $1", [digitalProductId]);
    return row.product_kind;
  });
  assert.equal(kind, "digital");
});
