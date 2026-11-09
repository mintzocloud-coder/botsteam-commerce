// @botsteam-commerce/commerce-core — Master Spec v1.1 §36 delight UX tests.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import { priceCheckout } from "./pricing.mjs";
import { ANALYTICS_EVENT_TYPES } from "./analytics.mjs";
import {
  UX_COMPARE_MAX, getCompareList, addToCompare, removeFromCompare, listCompareProducts,
  runQuiz, createVideo, setVideoStatus, listPublishedVideos, listVideosForAdmin,
} from "./ux.mjs";

const tokenHash = (value) => createHash("sha256").update(value).digest("hex");

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });

// Seed: store + 5 products in 2 categories, with real ratings and
// real stock — the facet/quiz/compare numbers below come from these
// rows, not from fixtures.
//   P1 tees 999, 2×5★ reviews, stock 10 (in)
//   P2 tees 1999, 1×4★ review, stock 0 (out)
//   P3 mugs 499, no reviews, no inventory row (in — untracked)
//   P4 mugs 2999, 1×3★ review, stock 5 reserved 5 (out)
//   P5 tees 1499, no reviews, stock 3 (in)
async function seedStore(orgId, slug) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, `${slug}-store`, `${slug} Store`],
    );
    const cats = {};
    for (const [key, title] of [["tees", "Tees"], ["mugs", "Mugs"]]) {
      const { rows: [cat] } = await c.query(
        "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', $3, $4, 'published') RETURNING id",
        [orgId, store.id, key, title],
      );
      cats[key] = cat;
    }
    const products = {};
    for (const [key, cat, price] of [["p1", "tees", 999], ["p2", "tees", 1999], ["p3", "mugs", 499], ["p4", "mugs", 2999], ["p5", "tees", 1499]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-${key}`, `${slug} ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-${key.toUpperCase()}`, price],
      );
      await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 1)", [cats[cat].id, product.id]);
      products[key] = { product, variant, price };
    }
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, $2, 'test') RETURNING id", [orgId, `${slug} Supplier`]);
    // P1 in (10), P2 out (0), P3 untracked, P4 out (5 reserved of 5), P5 in (3).
    for (const [key, available, reserved] of [["p1", 10, 0], ["p2", 0, 0], ["p4", 5, 5], ["p5", 3, 0]]) {
      await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, $4, $5)", [orgId, products[key].variant.id, supplier.id, available, reserved]);
    }
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD') ON CONFLICT DO NOTHING", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false) ON CONFLICT DO NOTHING", [orgId, store.id]);
    // One order per reviewed product, then the approved review itself.
    for (const [key, ratings] of [["p1", [5, 5]], ["p2", [4]], ["p4", [3]]]) {
      for (const rating of ratings) {
        const orderId = await seedOrder(c, orgId, store, products[key], 1);
        const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `ux-${randomUUID()}@example.test`, "UX Buyer"]);
        await c.query(
          "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, $6, 'Great product.', 'approved')",
          [orgId, store.id, products[key].product.id, customer.id, orderId, rating],
        );
      }
    }
    return { store, brand, products };
  });
}

async function seedOrder(c, orgId, store, { variant, price }, quantity) {
  const { rows: [cart] } = await c.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`ux-${randomUUID()}`)],
  );
  const { rows: [quote] } = await c.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
    [variant.id, price],
  );
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variant.id, quantity, price]);
  const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variant.id, quote.id, quantity, price]);
  const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7) RETURNING id",
    [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
  );
  await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variant.id, quote.id, quantity, price]);
  return order.id;
}

test("ux drift: 4 tables, RLS forced, 5 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'ux_%' ORDER BY table_name",
    );
    assert.deepEqual(rows.map((r) => r.table_name), ["ux_compare_items", "ux_compare_lists", "ux_product_videos", "ux_quiz_sessions"]);
    assert.deepEqual(await c.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ux_product_videos' ORDER BY ordinal_position").then((r) => r.rows.map((x) => x.column_name)), ["id", "org_id", "store_id", "product_id", "video_url", "title", "caption", "thumbnail_url", "sort_order", "status", "created_at", "updated_at"]);
    const { rows: [forced] } = await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'ux_%' AND relforcerowsecurity = true");
    assert.equal(forced.n, 4, "every ux table is RLS FORCED");
    const { rows: [machine] } = await c.query("SELECT count(*)::int AS n FROM state_transitions WHERE entity = 'ux_product_videos'");
    assert.equal(machine.n, 5, "5 machine rows from 0055 (NULL->draft, draft->approved, draft->rejected, approved->published, approved->rejected)");
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "390 + 30 (0056 p1 growth) + 28 (0057 p2 growth) + 22 (0058 agentic commerce) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("ux taxonomy: §39 action events implemented, passive views stay consent-gated", { skip: !hasDb && skipReason }, async () => {
  for (const type of ["search_submitted", "filter_applied", "variant_selected", "bundle_viewed", "bundle_added", "recommendation_clicked", "video_engaged", "support_contacted"]) {
    assert.equal(ANALYTICS_EVENT_TYPES[type]?.implemented, true, `${type} is implemented`);
    assert.equal(ANALYTICS_EVENT_TYPES[type]?.consentRequired, false, `${type} needs no consent — it is an explicit action`);
  }
  assert.equal(ANALYTICS_EVENT_TYPES.product_view.implemented, false, "product_view stays unrecorded — passive browsing is consent-gated");
  assert.equal(ANALYTICS_EVENT_TYPES.page_view.implemented, false, "page_view stays unrecorded");
});

test("ux compare: add up to 4, fifth refused, remove frees a slot, list shows real prices/ratings/stock", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, products } = await seedStore(orgId, "ux-compare");
  const session = tokenHash(`ux-compare-${randomUUID()}`);
  await asOrg(setupCtx.app, orgId, async (c) => {
    for (const key of ["p1", "p2", "p3", "p4"]) await addToCompare(c, orgId, store.id, session, products[key].product.id);
    // Adding p1 again is a no-op, not a fifth item.
    await addToCompare(c, orgId, store.id, session, products.p1.product.id);
    await assert.rejects(addToCompare(c, orgId, store.id, session, products.p5.product.id), (err) => err.code === "ux_compare_full");
    const rows = await listCompareProducts(c, orgId, store.id, session);
    assert.equal(rows.length, 4, "still 4 after the refused fifth");
    const bySlug = Object.fromEntries(rows.map((r) => [r.slug, r]));
    assert.equal(Number(bySlug["ux-compare-p1"].price_minor), 999, "P1 from-price is its real lowest variant price");
    assert.equal(Number(bySlug["ux-compare-p1"].average_rating), 5, "P1 average is its real verified rating");
    assert.equal(bySlug["ux-compare-p1"].stock_status, "in_stock", "P1 has stock");
    assert.equal(bySlug["ux-compare-p2"].stock_status, "out_of_stock", "P2 is exhausted");
    assert.equal(bySlug["ux-compare-p3"].stock_status, "in_stock", "P3 is untracked, so sellable");
    assert.equal(bySlug["ux-compare-p4"].stock_status, "out_of_stock", "P4 is fully reserved");
    await removeFromCompare(c, orgId, store.id, session, products.p2.product.id);
    await addToCompare(c, orgId, store.id, session, products.p5.product.id);
    assert.equal((await listCompareProducts(c, orgId, store.id, session)).length, 4, "removing one frees a slot");
    await assert.rejects(addToCompare(c, orgId, store.id, session, randomUUID()), (err) => err.code === "ux_product_not_found");
  });
});

test("ux quiz: budget + category match, ranked by verified rating, empty is honest, bad inputs refused", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, products } = await seedStore(orgId, "ux-quiz");
  const session = tokenHash(`ux-quiz-${randomUUID()}`);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const tees = await runQuiz(c, orgId, store.id, session, { recipient: "someone_else", occasion: "birthday", maxPriceMinor: 1500, categorySlug: "tees" });
    assert.deepEqual(tees.products.map((p) => p.slug), ["ux-quiz-p1", "ux-quiz-p5"], "only tees under 1500, best rated first (P1 5★ before P5 unrated)");
    assert.equal(tees.session.result_product_ids.length, 2, "the session stores its result ids");
    const all = await runQuiz(c, orgId, store.id, session, { recipient: "myself", occasion: "just_because", maxPriceMinor: null, categorySlug: null });
    assert.deepEqual(all.products.map((p) => p.slug), ["ux-quiz-p1", "ux-quiz-p2", "ux-quiz-p4", "ux-quiz-p3", "ux-quiz-p5"], "no filters: rated first (5, 4, 3), unrated last by price (499 before 1499)");
    const none = await runQuiz(c, orgId, store.id, session, { recipient: "myself", occasion: "festival", maxPriceMinor: 100, categorySlug: "mugs" });
    assert.equal(none.products.length, 0, "nothing under 100 in mugs — empty, not invented");
    assert.deepEqual(none.session.result_product_ids, [], "the empty session still records the run");
    await assert.rejects(runQuiz(c, orgId, store.id, session, { recipient: "me", occasion: "birthday" }), (err) => err.code === "ux_quiz_bad_recipient");
    await assert.rejects(runQuiz(c, orgId, store.id, session, { recipient: "myself", occasion: "xmas" }), (err) => err.code === "ux_quiz_bad_occasion");
    await assert.rejects(runQuiz(c, orgId, store.id, session, { recipient: "myself", occasion: "birthday", categorySlug: "nope" }), (err) => err.code === "ux_quiz_bad_category");
    void products;
  });
});

test("ux videos: born draft, approve then publish, illegal jumps refused, only published renders", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { store, products } = await seedStore(orgId, "ux-video");
  await asOrg(setupCtx.app, orgId, async (c) => {
    const video = await createVideo(c, orgId, store.id, products.p1.product.id, { videoUrl: "https://cdn.example.test/v1.mp4", title: "How it fits", caption: "30 seconds, muted first" });
    assert.equal(video.status, "draft", "a video is born draft — the owner reviews it first");
    assert.equal((await listPublishedVideos(c, store.id, products.p1.product.id)).length, 0, "drafts never render");
    await assert.rejects(setVideoStatus(c, orgId, video.id, "published"), (err) => err.code === "invalid_transition", "draft cannot jump straight to published");
    await setVideoStatus(c, orgId, video.id, "approved");
    assert.equal((await listPublishedVideos(c, store.id, products.p1.product.id)).length, 0, "approved is still not published");
    await setVideoStatus(c, orgId, video.id, "published");
    const published = await listPublishedVideos(c, store.id, products.p1.product.id);
    assert.equal(published.length, 1, "published renders");
    assert.equal(published[0].video_url, "https://cdn.example.test/v1.mp4");
    const admin = await listVideosForAdmin(c, orgId, store.id);
    assert.equal(admin[0].product_name, "ux-video P1", "the admin list names the product");
    await assert.rejects(createVideo(c, orgId, store.id, products.p1.product.id, { videoUrl: "http://cdn.example.test/v2.mp4", title: "Bad" }), (err) => err.code === "ux_video_bad_url");
    await assert.rejects(createVideo(c, orgId, store.id, randomUUID(), { videoUrl: "https://cdn.example.test/v3.mp4", title: "Ghost" }), (err) => err.code === "ux_product_not_found");
  });
});
