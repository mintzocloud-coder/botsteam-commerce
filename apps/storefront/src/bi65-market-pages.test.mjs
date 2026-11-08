// Direct-call tests for the Wave 0065 market-expansion admin
// page (bi65-market-pages.mjs): ranked-table rendering with the
// per-market checklist, the recompute POST, and RBAC enforcement
// (bi.manage).
//
// NOTE: these tests call the page/action functions directly with
// a database client, not over HTTP. The route does not exist in
// admin.mjs yet — the integrator wires dispatch, nav and routes
// into handleAdmin later. The owner-session and CSRF gates live
// in server.mjs / handleAdmin around those functions (the same
// layer that gates the BI pages), so they are exercised once the
// wiring lands; what is verified here is everything this module
// owns: rendering, the POST action, and the permission checks.
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_b65d node --test apps/storefront/src/bi65-market-pages.test.mjs
//
// Test files run serially; each scenario seeds its own org so
// scenarios cannot leak into each other.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { MARKET_POLICY_KINDS } from "../../../packages/commerce-core/src/bi-market-expansion.mjs";
import { walkCapability } from "../../../packages/commerce-core/src/supplier-capabilities.mjs";
import { configureStorePsp, activateStorePsp } from "../../../packages/commerce-core/src/multi-store.mjs";
import {
  marketExpansionPage,
  marketRecomputeRoute,
} from "./bi65-market-pages.mjs";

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

function urlWith(params = {}) {
  return { searchParams: new URLSearchParams(params) };
}

const DAY = "2026-11-07";

async function seedBase(slug) {
  const orgId = randomUUID();
  let ids;
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query(
      "INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id",
      [orgId, `${slug}-brand`, `${slug} Brand`],
    );
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [store.id, brand.id, `${slug}-product`, `${slug} Product`],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
      [product.id, `${slug}-SKU`],
    );
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id",
      [orgId, `${slug} Supplier`],
    );
    const { rows: [sp] } = await c.query(
      "INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id",
      [supplier.id, `${slug}-SUP`, `${slug} Supply`],
    );
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)",
      [variant.id, sp.id],
    );
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'GB', 100, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'GB', 'GB VAT', 0, false)", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'CA', 'CA Tax', 0, false)", [orgId, store.id]);
    for (const kind of MARKET_POLICY_KINDS) {
      await c.query(
        "INSERT INTO store_policies (org_id, store_id, kind, body, status) VALUES ($1, $2, $3, 'Published policy text.', 'published')",
        [orgId, store.id, kind],
      );
    }
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    ids = { orgId, storeId: store.id, productId: product.id, supplierId: supplier.id, ownerId: owner.id, memberId: member.id };
  });
  await runAsOrg(orgId, async (c) => {
    const config = await configureStorePsp(c, orgId, ids.storeId, { provider: "test", mode: "test", vaultRef: "vault://test/psp" });
    await activateStorePsp(c, orgId, config.id);
    await walkCapability(c, orgId, { supplierId: ids.supplierId, capability: "create_order", to: "unverified" });
    await walkCapability(c, orgId, {
      supplierId: ids.supplierId, capability: "create_order", to: "verified_sandbox",
      scope: { countries: [], currencies: [] }, actorRef: "test",
    });
  });
  return ids;
}

test("market pages: recompute route + ranked table with checklist status", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-market");
  const empty = await runAsOrg(ids.orgId, async (c) =>
    marketExpansionPage(c, ids.orgId, urlWith({ store: ids.storeId, product: ids.productId })));
  assert.equal(empty.status, 200);
  assert.match(empty.html, /Market Expansion/);
  assert.match(empty.html, /evaluateProductMarket/);
  assert.match(empty.html, /no second scorer/);
  assert.match(empty.html, /store-level/);
  const recomputed = await runAsOrg(ids.orgId, async (c) =>
    marketRecomputeRoute(c, ids.orgId, {
      form: new URLSearchParams({ store_id: ids.storeId, product_id: ids.productId, date: DAY }),
      memberId: ids.ownerId, traceId: "bi65-market-recompute",
    }));
  assert.equal(recomputed.status, 303);
  assert.equal(recomputed.redirect, `/admin/bi/market-expansion?store=${ids.storeId}&product=${ids.productId}&date=${DAY}`);
  const page = await runAsOrg(ids.orgId, async (c) =>
    marketExpansionPage(c, ids.orgId, urlWith({ store: ids.storeId, product: ids.productId, date: DAY })));
  assert.equal(page.status, 200);
  // Ranking order CA > GB > US, with the scorer's exact scores.
  const caPos = page.html.indexOf(">CA<");
  const gbPos = page.html.indexOf(">GB<");
  const usPos = page.html.indexOf(">US<");
  assert.ok(caPos > 0 && gbPos > caPos && usPos > gbPos, "CA ranks first, then GB, then US");
  assert.match(page.html, /999/);
  assert.match(page.html, /899/);
  assert.match(page.html, /250/);
  assert.match(page.html, /d2c/);
  assert.match(page.html, /not ready/, "CA is not ready — it has no shipping rule");
  assert.match(page.html, /no_shipping_rules_row_for_country/, "the missing CA shipping rule is shown unchecked with its reason");
  assert.match(page.html, /✓ ready/, "US passes all five checks");
});

test("market pages: recompute route denies a member without bi.manage", { skip: !hasDb && skipReason }, async () => {
  const ids = await seedBase("bi65p-market-deny");
  const denied = await runAsOrg(ids.orgId, async (c) =>
    marketRecomputeRoute(c, ids.orgId, {
      form: new URLSearchParams({ store_id: ids.storeId, product_id: ids.productId, date: DAY }),
      memberId: ids.memberId, traceId: "bi65-market-denied",
    }));
  assert.equal(denied.status, 403);
  const noProduct = await runAsOrg(ids.orgId, async (c) =>
    marketRecomputeRoute(c, ids.orgId, {
      form: new URLSearchParams({ store_id: ids.storeId, product_id: "", date: DAY }),
      memberId: ids.ownerId, traceId: "bi65-market-noproduct",
    }));
  assert.equal(noProduct.status, 200, "a missing product re-renders the page with the error");
  assert.match(noProduct.html, /per product/);
});
