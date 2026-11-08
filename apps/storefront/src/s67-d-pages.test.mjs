// Real-Postgres tests for the Wave 0067 §63 closure + substitute
// admin pages (s67-d-pages.mjs).
//
//   TEST_DATABASE_URL=<redacted>
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// NOTE on scope: the admin dispatch (handleAdmin in admin.mjs)
// is wired by the coordinator — this file does not edit it. So
// these tests drive the exported page + route functions directly
// with a real org-scoped client, exactly as handleAdmin would
// after its session + CSRF checks. The no-session case is covered
// at the route layer (memberId null -> 403, write never runs);
// the CSRF gate itself lives in handleAdmin and is already
// covered by the BI pages tests for the routes wired through it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { escapeHtml } from "./render.mjs";
import { acceptancePage, acceptanceMarkRoute, substitutesPage, substituteAcceptRoute, substituteRejectRoute, substituteCancelRoute } from "./s67-d-pages.mjs";
import { getAcceptance63Status } from "../../../packages/commerce-core/src/acceptance-63.mjs";
import { proposeSubstitute, getSubstitute } from "../../../packages/commerce-core/src/substitutes.mjs";
import { registerSupplier, walkCapability } from "../../../packages/commerce-core/src/supplier-capabilities.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";

let ctx;
let orgId;
let ownerId;
let memberId;
let scenario;
let orderId;
let proposalId;

const url = (path) => new URL(`http://s67d-pages.example.test${path}`);

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

const runAsOrg = (orgId, fn) => asOrg(ctx.app, orgId, fn);

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  scenario = await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, "s67d-pages-org", "S67D Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "s67d-pages-brand", "S67D Pages Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "s67d-pages-store", "S67D Pages Store"],
    );
    const { rows: [product] } = await c.query("INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id", [store.id, brand.id, "s67d-pages-widget", "S67D Pages Widget"]);
    const { rows: [orig] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id", [product.id, "s67d-pages-ORIG", 1999]);
    const { rows: [sub] } = await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id", [product.id, "s67d-pages-SUB", 1499]);
    const supplier = await registerSupplier(c, orgId, { name: "S67D Pages Supplier", adapter: "test" });
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, $2, $3) RETURNING id", [supplier.id, "s67d-pages-SUP", "S67D Pages Supply"]);
    await c.query(
      "INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, lead_time_days, is_primary) VALUES ($1, $2, 1000, 'USD', 5, true) RETURNING id",
      [sub.id, sp.id],
    );
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 0, 0)", [orgId, orig.id, supplier.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    return { store, brand, orig, sub, supplier };
  });
  await runAsOrg(orgId, async (c) => {
    await walkCapability(c, orgId, { supplierId: scenario.supplier.id, capability: "create_order", to: "verified_sandbox", verifiedBy: "test" });
  });
  // A placed (unpaid) order for the out-of-stock original variant.
  orderId = await runAsOrg(orgId, async (c) => {
    const { rows: [cart] } = await c.query("INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, now() + interval '1 day') RETURNING id", [scenario.store.id, tokenHash("s67d-pages-cart"), "USD"]);
    const { rows: [quote] } = await c.query("INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_from, valid_until) VALUES ($1, $2, 'USD', now(), now() + interval '1 hour') RETURNING id", [scenario.orig.id, 1999]);
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, $3, 'USD')", [cart.id, scenario.orig.id, 1999]);
    const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
    await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [checkout.id, scenario.orig.id, quote.id, 1999]);
    const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "buyer-s67d-pages@example.test", "Test Buyer"]);
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    const { rows: [order] } = await c.query(
      `INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, customer_id, freight_minor, tax_minor, discount_minor, price_quote_id)
       VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7, $8) RETURNING id`,
      [scenario.store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, customer.id, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
    );
    await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, 1, $4, 'USD')", [order.id, scenario.orig.id, quote.id, 1999]);
    return order.id;
  });
  const proposal = await runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, {
    orderId, originalVariantId: scenario.orig.id, substituteVariantId: scenario.sub.id,
    fitNote: "Same size, closest colour in stock",
  }));
  proposalId = proposal.id;
  await runAsOrg(orgId, async (c) => {
    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerId = owner.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(randomUUID())],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(randomUUID())],
    );
  });
});

test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

const asOrgClient = (fn) => asOrg(ctx.app, orgId, fn);

test("acceptance page renders all 12 §63 items with statuses and mark controls for the owner", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => acceptancePage(c, orgId, url("/admin/acceptance"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Acceptance — §63 Closure/);
  const items = getAcceptance63Status();
  assert.equal(items.length, 12);
  for (const item of items) assert.match(page.html, new RegExp(escapeHtml(item.title.slice(0, 40)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(page.html, /Pass: <strong>\d+<\/strong>/);
  assert.match(page.html, /Mark/);
  // The BI GET pattern: no memberId renders too (owner session gate already ran).
  const anon = await asOrgClient((c) => acceptancePage(c, orgId, url("/admin/acceptance")));
  assert.equal(anon.status, 200);
  // A plain member without acceptance.manage is denied on the view.
  const denied = await asOrgClient((c) => acceptancePage(c, orgId, url("/admin/acceptance"), { memberId }));
  assert.equal(denied.status, 403);
});

test("substitutes page renders the proposed row with price, ETA and decision controls for the owner", { skip: !hasDb && skipReason }, async () => {
  const page = await asOrgClient((c) => substitutesPage(c, orgId, url("/admin/substitutes"), { memberId: ownerId }));
  assert.equal(page.status, 200);
  assert.match(page.html, /Substitute Proposals/);
  assert.match(page.html, new RegExp(proposalId));
  assert.match(page.html, /1499/);
  assert.match(page.html, /14/);
  assert.match(page.html, /Accept/);
  assert.match(page.html, /Reject/);
  assert.match(page.html, /Cancel/);
  const anon = await asOrgClient((c) => substitutesPage(c, orgId, url("/admin/substitutes")));
  assert.equal(anon.status, 200);
  const denied = await asOrgClient((c) => substitutesPage(c, orgId, url("/admin/substitutes"), { memberId }));
  assert.equal(denied.status, 403);
});

test("acceptance mark route: member and null memberId are denied; owner marks with evidence", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => acceptanceMarkRoute(c, orgId, { itemId: "2", status: "partial", note: "acceptance-63-2 regression check", memberId, traceId: null }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => acceptanceMarkRoute(c, orgId, { itemId: "2", status: "partial", note: "acceptance-63-2 regression check", memberId: null, traceId: null }));
  assert.equal(deniedNull.status, 403);
  const noNote = await asOrgClient((c) => acceptanceMarkRoute(c, orgId, { itemId: "2", status: "partial", note: "", memberId: ownerId, traceId: null }));
  assert.equal(noNote.status, 200, "a mark without evidence re-renders the page with the error");
  assert.match(noNote.html, /evidence note/);
  const marked = await asOrgClient((c) => acceptanceMarkRoute(c, orgId, { itemId: "2", status: "partial", note: "acceptance-63-2 regression check", memberId: ownerId, traceId: null }));
  assert.equal(marked.status, 303);
  assert.equal(marked.redirect, "/admin/acceptance");
  assert.equal(getAcceptance63Status().find((i) => i.id === 2).status, "partial");
  assert.match(getAcceptance63Status().find((i) => i.id === 2).note, /acceptance-63-2/);
  const audit = await asOrgClient((c) => c.query("SELECT action, details FROM audit_events WHERE org_id = $1 AND entity_type = 'acceptance_63'", [orgId]));
  assert.ok(audit.rows.some((r) => r.action === "acceptance_63_marked" && r.details.itemId === 2));
});

test("substitute routes: member and null memberId are denied; owner accepts then cancels", { skip: !hasDb && skipReason }, async () => {
  const deniedMember = await asOrgClient((c) => substituteAcceptRoute(c, orgId, { proposalId, memberId, traceId: null }));
  assert.equal(deniedMember.status, 403);
  const deniedNull = await asOrgClient((c) => substituteAcceptRoute(c, orgId, { proposalId, memberId: null, traceId: null }));
  assert.equal(deniedNull.status, 403);
  const stillProposed = await asOrgClient((c) => getSubstitute(c, orgId, proposalId));
  assert.equal(stillProposed.status, "proposed", "denied attempts changed nothing");
  const accepted = await asOrgClient((c) => substituteAcceptRoute(c, orgId, { proposalId, memberId: ownerId, traceId: null }));
  assert.equal(accepted.status, 303);
  assert.equal(accepted.redirect, "/admin/substitutes");
  assert.equal((await asOrgClient((c) => getSubstitute(c, orgId, proposalId))).status, "accepted");
  const cancelled = await asOrgClient((c) => substituteCancelRoute(c, orgId, { proposalId, memberId: ownerId, traceId: null }));
  assert.equal(cancelled.status, 303);
  assert.equal((await asOrgClient((c) => getSubstitute(c, orgId, proposalId))).status, "cancelled");
  const audit = await asOrgClient((c) => c.query("SELECT action FROM audit_events WHERE org_id = $1 AND entity_id = $2", [orgId, proposalId]));
  assert.ok(audit.rows.some((r) => r.action === "substitute_accepted"));
  assert.ok(audit.rows.some((r) => r.action === "substitute_cancelled"));
});

test("substitute reject route: owner rejects a fresh proposal", { skip: !hasDb && skipReason }, async () => {
  const fresh = await runAsOrg(orgId, async (c) => proposeSubstitute(c, orgId, {
    orderId, originalVariantId: scenario.orig.id, substituteVariantId: scenario.sub.id,
    fitNote: "Second proposal for the reject path",
  }));
  const rejected = await asOrgClient((c) => substituteRejectRoute(c, orgId, { proposalId: fresh.id, memberId: ownerId, traceId: null }));
  assert.equal(rejected.status, 303);
  assert.equal(rejected.redirect, "/admin/substitutes");
  assert.equal((await asOrgClient((c) => getSubstitute(c, orgId, fresh.id))).status, "rejected");
});
