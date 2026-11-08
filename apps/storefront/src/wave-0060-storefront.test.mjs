import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { createPromotion, activatePromotion } from "../../../packages/commerce-core/src/promotions.mjs";
import { renderBlock, renderHomePage, renderCheckoutPage, productCard, renderProductGallery } from "./render.mjs";
import { queueOrderConfirmationNotification } from "./checkout.mjs";

// Wave 0060 storefront must-haves + test-PSP checkout payment UI.
// Real-Postgres + real-HTTP, on the builder's OWN database
// (commerce_test_s via TEST_DATABASE_URL) — never the shared one.

let ctx;
let storefront;
let port;
const HOST = "wave0060.example.test";
let orgId;
let storeId;
let widget;
let gadget;
let widgetProduct;
let gadgetProduct;

test.before(async () => {
  if (!hasDb) return;
  process.env.PSP_TEST_WEBHOOK_SECRET = "test-only-wave0060-secret";
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave0060", "Wave 0060 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "wave-brand",
      "Wave Brand",
    ]);
    await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3)", [orgId, "empty-brand", "Empty Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "wave-store", "Wave Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      HOST,
    ]);
    await c.query("INSERT INTO store_locales (org_id, store_id, locale, is_default) VALUES ($1, $2, 'en-US', true), ($1, $2, 'hi-IN', false)", [
      orgId,
      store.id,
    ]);
    const { rows: [w] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, 'widget', 'Widget One', 'A fine widget.', 'active') RETURNING id",
      [store.id, brand.id],
    );
    widgetProduct = w.id;
    const { rows: [wv] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
      [w.id, "WIDGET-1", 1999],
    );
    widget = wv.id;
    const { rows: [g] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'gadget', 'Gadget Two', 'active') RETURNING id",
      [store.id, brand.id],
    );
    gadgetProduct = g.id;
    const { rows: [gv] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
      [g.id, "GADGET-1", 2999],
    );
    gadget = gv.id;
    // PDP gallery: a primary + a secondary image for the widget,
    // nothing for the gadget.
    await c.query(
      "INSERT INTO product_media (org_id, product_id, source_url, alt_text, position, is_primary, media_type) VALUES ($1, $2, 'https://example.test/widget-main.jpg', 'Widget One front view', 1, true, 'image'), ($1, $2, 'https://example.test/widget-side.jpg', 'Widget One side view', 2, false, 'image')",
      [orgId, w.id],
    );
    // A real 10% promotion on the widget (drives the card badge
    // and the deals section — no invented discount anywhere).
    const { promotion } = await createPromotion(c, orgId, {
      storeId: store.id,
      name: "Widget 10% off",
      kind: "percentage_discount",
      currency: "INR",
      rules: [{ scope: "product", targetId: w.id, discountBps: 1000 }],
    });
    await activatePromotion(c, orgId, promotion.id);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 499, 'INR')", [
      orgId,
      store.id,
    ]);
    await c.query(
      "INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'GST', 1800, false)",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO posts (org_id, store_id, slug, title, body, status, published_at) VALUES ($1, $2, 'how-to-choose', 'How to choose a widget', 'Pick the one that fits.', 'published', now() - interval '1 day')",
      [orgId, store.id],
    );
    // One approved bundle (widget + gadget, set price ₹40.00),
    // one draft bundle that must never render.
    await c.query(
      "INSERT INTO d2c_bundles (org_id, store_id, name, member_variant_ids, set_price_minor, source, status) VALUES ($1, $2, 'Widget + Gadget set', $3::jsonb, 4000, 'manual', 'approved')",
      [orgId, store.id, JSON.stringify([widget, gadget])],
    );
    await c.query(
      "INSERT INTO d2c_bundles (org_id, store_id, name, member_variant_ids, set_price_minor, source, status) VALUES ($1, $2, 'Draft set', $3::jsonb, 1000, 'manual', 'draft')",
      [orgId, store.id, JSON.stringify([widget, gadget])],
    );
    // Policies: privacy published, returns still a draft.
    await c.query("INSERT INTO store_policies (org_id, store_id, kind, body, status) VALUES ($1, $2, 'privacy', 'We never sell your data.\n\nWe keep it to fulfil orders.', 'published')", [
      orgId,
      store.id,
    ]);
    await c.query("INSERT INTO store_policies (org_id, store_id, kind, body, status) VALUES ($1, $2, 'returns', 'Draft returns text.', 'draft')", [
      orgId,
      store.id,
    ]);
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const jar = {};
function request({ method = "GET", path, body = null, headers = {} }) {
  const payload = body ? new URLSearchParams(body).toString() : null;
  const cookie = Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: { Host: HOST, ...(cookie ? { Cookie: cookie } : {}), ...(payload ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(payload) } : {}), ...headers },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          const sc = res.headers["set-cookie"];
          for (const c of Array.isArray(sc) ? sc : sc ? [sc] : []) {
            const [pair] = c.split(";");
            const eq = pair.indexOf("=");
            if (eq > 0) jar[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
          resolve({ status: res.statusCode, location: res.headers.location, text: data });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const DETAILS = {
  name: "Asha Patel",
  email: "asha@example.in",
  phone: "9876543210",
  line1: "12 MG Road",
  line2: "",
  city: "Surat",
  state: "Gujarat",
  postal_code: "395001",
  country: "IN",
};

async function startCheckout(quantity = "2") {
  await request({ method: "POST", path: "/cart/add", body: { variant_id: widget, quantity } });
  const initiated = await request({ method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(initiated.status, 303);
  return initiated.location; // /checkout/:id
}

async function placeOrder() {
  const checkoutPath = await startCheckout();
  const placed = await request({ method: "POST", path: `${checkoutPath}/place`, body: DETAILS });
  assert.equal(placed.status, 303);
  assert.match(placed.location, /^\/orders\/[0-9a-f-]{36}$/);
  return placed.location.split("/")[2];
}

async function orderRow(orderId) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT id, order_number, status, total_minor, currency, customer_id FROM merchant_orders WHERE id = $1", [orderId]);
    const { rows: intents } = await c.query("SELECT provider_intent_id, amount_minor, status FROM payment_intents WHERE order_id = $1 ORDER BY created_at ASC", [orderId]);
    const { rows: [outbox] } = await c.query("SELECT COUNT(*)::int AS n FROM outbox_messages WHERE event_type = 'order.paid' AND payload->>'order_id' = $1", [orderId]);
    return { order, intents, outboxPaid: outbox.n };
  });
}

test("a1: PDP gallery shows primary media first with alt text; no media is an honest empty state", { skip: !hasDb && skipReason }, async () => {
  const widgetPage = await request({ path: "/products/widget" });
  assert.equal(widgetPage.status, 200);
  assert.match(widgetPage.text, /widget-main\.jpg/);
  assert.match(widgetPage.text, /Widget One front view/);
  assert.match(widgetPage.text, /widget-side\.jpg/);
  assert.ok(
    widgetPage.text.indexOf("widget-main.jpg") < widgetPage.text.indexOf("widget-side.jpg"),
    "the primary image comes first",
  );
  const gadgetPage = await request({ path: "/products/gadget" });
  assert.equal(gadgetPage.status, 200);
  assert.match(gadgetPage.text, /No photos for this product yet/);
  // Unit: the gallery helper orders nothing itself — it renders
  // what the server hands it, primary first.
  const gallery = renderProductGallery(
    [
      { source_url: "https://example.test/a.jpg", alt_text: "A", media_type: "image" },
      { source_url: "https://example.test/b.jpg", alt_text: "B", media_type: "image" },
    ],
    "Widget One",
  );
  assert.match(gallery, /a\.jpg/);
  assert.match(renderProductGallery([], "Widget One"), /No photos for this product yet/);
});

test("a2: product cards carry a thumbnail, a real discount badge, quick-add and wishlist — and no invented rating", { skip: !hasDb && skipReason }, async () => {
  const shop = await request({ path: "/shop" });
  assert.equal(shop.status, 200);
  assert.match(shop.text, /widget-main\.jpg/, "primary media thumbnail on the card");
  assert.match(shop.text, /Save/, "the real 10% promotion badges the card");
  assert.match(shop.text, /Quick add/);
  assert.match(shop.text, /Save to wishlist/);
  assert.doesNotMatch(shop.text, /verified review/, "no reviews exist yet, so no rating is shown");
  // Unit: a card with no enrichment renders no badge, no stars,
  // no quick-add — it never invents them.
  const bare = productCard({ id: randomUUID(), slug: "bare", name: "Bare", price_minor: 1000 }, "INR");
  assert.doesNotMatch(bare, /Quick add/);
  assert.doesNotMatch(bare, /Best seller|Verified purchase/);
  assert.doesNotMatch(bare, /Save ₹/, "no discount badge without a real promotion");
  assert.doesNotMatch(bare, /★/);
});

test("a3: a real order + an approved review light up the homepage sections", { skip: !hasDb && skipReason }, async () => {
  const orderId = await placeOrder();
  const { order } = await orderRow(orderId);
  // One approved review (verified purchase) + one pending review
  // that must never render anywhere public.
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query(
      "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, title, body, status) VALUES ($1, $2, $3, $4, $5, 5, 'Loved it', 'Works exactly as described.', 'approved')",
      [orgId, storeId, widgetProduct, order.customer_id, orderId],
    );
    await c.query(
      "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, 2, 'Pending words here.', 'pending')",
      [orgId, storeId, gadgetProduct, order.customer_id, orderId],
    );
  });
  const home = await request({ path: "/" });
  assert.equal(home.status, 200);
  assert.match(home.text, /Trending/);
  assert.match(home.text, /Best sellers/);
  assert.match(home.text, /Widget One/, "the bought widget trends and best-sells");
  assert.match(home.text, /Widget \+ Gadget set/);
  assert.doesNotMatch(home.text, /Draft set/);
  assert.match(home.text, /New arrivals/);
  assert.match(home.text, /Deals/);
  assert.match(home.text, /What customers say/);
  assert.match(home.text, /Works exactly as described/);
  assert.doesNotMatch(home.text, /Pending words here/);
  assert.match(home.text, /How to choose a widget/, "guides come from published posts");
  assert.match(home.text, /Stay in the loop/, "newsletter section");
  assert.match(home.text, /Shop by occasion/);
  assert.match(home.text, /\/gift-guide/);
  const shop = await request({ path: "/shop" });
  assert.match(shop.text, /5\.0 \(1 verified review\)/, "stars come from the approved review only");
  assert.match(shop.text, /Verified purchase/);
});

test("a3: block types render honest empty states from data, and the trust block never invents a promise", { skip: !hasDb && skipReason }, async () => {
  assert.match(renderBlock({ type: "trending", settings: {} }, { currency: "INR", trending: [] }), /Nothing is trending yet/);
  assert.match(renderBlock({ type: "best_sellers", settings: {} }, { currency: "INR", bestSellers: [] }), /No best sellers yet/);
  assert.match(renderBlock({ type: "bundles", settings: {} }, { currency: "INR", bundles: [] }), /No bundles yet/);
  assert.match(renderBlock({ type: "deals", settings: {} }, { currency: "INR", deals: [] }), /No discounted products right now/);
  assert.match(renderBlock({ type: "reviews", settings: {} }, { currency: "INR", reviews: [] }), /No verified reviews yet/);
  assert.match(renderBlock({ type: "guides", settings: {} }, { currency: "INR", guides: [] }), /No guides published yet/);
  assert.equal(renderBlock({ type: "trust", settings: {} }, { currency: "INR" }), "", "no owner-written promise, no trust strip");
  assert.match(
    renderBlock({ type: "trust", settings: { lines: ["Free returns within 7 days."] } }, { currency: "INR" }),
    /Free returns within 7 days/,
  );
  assert.match(renderBlock({ type: "newsletter", settings: {} }, { currency: "INR" }), /action="\/newsletter"/);
  assert.match(renderBlock({ type: "shoppable_video", settings: {} }, { currency: "INR", videos: [] }), /^$/);
  // A published home page built from the new block types renders
  // through renderHomePage from a hand-built page object.
  const home = renderHomePage({
    store: { name: "Wave Store" },
    tokens: undefined,
    nav: [],
    legal: [],
    chrome: {},
    page: { blocks: [{ type: "trending", settings: { title: "Hot now" } }] },
    products: [],
    currency: "INR",
    sections: { trending: [{ id: randomUUID(), slug: "widget", name: "Widget One", price_minor: 1999 }] },
  });
  assert.match(home, /Hot now/);
  assert.match(home, /Widget One/);
});

test("a3: page_blocks type CHECK allows all 16 renderBlock types (migration 0060 widened it) and still rejects unknown types", { skip: !hasDb && skipReason }, async () => {
  const types = [
    "hero", "product_grid", "text", "image", "spacer",
    "category_grid", "trending", "best_sellers", "bundles",
    "new_arrivals", "reviews", "shoppable_video", "trust", "guides",
    "newsletter", "deals",
  ];
  const inserted = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [page] } = await c.query("INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'home', 'Home', 'published') RETURNING id", [
      orgId,
      storeId,
    ]);
    let n = 0;
    for (const [i, type] of types.entries()) {
      await c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, $3, $4, $5::jsonb)", [
        orgId,
        page.id,
        type,
        i,
        JSON.stringify({ type }),
      ]);
      n += 1;
    }
    return { pageId: page.id, n };
  });
  assert.equal(inserted.n, 16);
  await assert.rejects(
    asOrg(ctx.app, orgId, async (c) => {
      const { rows: [page] } = await c.query("SELECT id FROM pages WHERE org_id = $1 AND slug = 'home' LIMIT 1", [orgId]);
      await c.query("INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'video', 99, '{}'::jsonb)", [
        orgId,
        page.id,
      ]);
    }),
    (err) => err.code === "23514",
  );
});

test("a4: bundles, gift-guide, gift-cards, brands, reviews, policies", { skip: !hasDb && skipReason }, async () => {
  const bundles = await request({ path: "/bundles" });
  assert.equal(bundles.status, 200);
  assert.match(bundles.text, /Widget \+ Gadget set/);
  assert.match(bundles.text, /₹40\.00/, "the bundle set price");
  assert.doesNotMatch(bundles.text, /Draft set/);
  const giftGuide = await request({ path: "/gift-guide" });
  assert.equal(giftGuide.status, 200);
  assert.match(giftGuide.text, /Find the right gift/);
  const quizResult = await request({ method: "POST", path: "/gift-guide", body: { recipient: "someone_else", occasion: "birthday", budget: "100", category: "" } });
  assert.equal(quizResult.status, 200);
  assert.match(quizResult.text, /Matches/);
  assert.match(quizResult.text, /Widget One/);
  const giftCards = await request({ path: "/gift-cards" });
  assert.equal(giftCards.status, 200);
  // Wave 0063: gift cards sell for real now (test PSP) — the old
  // "not available yet" placeholder is gone by design.
  assert.match(giftCards.text, /Buy a gift card/);
  assert.match(giftCards.text, /action="\/gift-cards\/purchase"/);
  assert.match(giftCards.text, /Check a gift card balance/);
  assert.doesNotMatch(giftCards.text, /not available yet/);
  const brands = await request({ path: "/brands" });
  assert.equal(brands.status, 200);
  assert.match(brands.text, /Wave Brand/);
  assert.match(brands.text, /Empty Brand/);
  assert.match(brands.text, /0 products/);
  const reviews = await request({ path: "/reviews" });
  assert.equal(reviews.status, 200);
  assert.match(reviews.text, /Works exactly as described/);
  assert.doesNotMatch(reviews.text, /Pending words here/);
  const privacy = await request({ path: "/policies/privacy" });
  assert.equal(privacy.status, 200);
  assert.match(privacy.text, /We never sell your data/);
  assert.equal((await request({ path: "/policies/returns" })).status, 404, "draft policy is a 404");
  assert.equal((await request({ path: "/policies/faq" })).status, 404, "no such policy kind");
  const newsletter = await request({ method: "POST", path: "/newsletter", body: { email: "reader@example.in" } });
  assert.equal(newsletter.status, 200);
  assert.match(newsletter.text, /Thank you/);
  const stored = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM inbox_messages WHERE provider = 'newsletter' AND event_type = 'newsletter_signup'");
    return rows[0].n;
  });
  assert.equal(stored, 1, "the signup is stored durably, nothing is sent");
  assert.equal((await request({ method: "POST", path: "/newsletter", body: { email: "not-an-email" } })).status, 400);
});

test("a5: sticky header, mobile bottom nav, and the footer country/language picker", { skip: !hasDb && skipReason }, async () => {
  const home = await request({ path: "/" });
  assert.equal(home.status, 200);
  assert.match(home.text, /position: sticky/, "the header sticks");
  assert.match(home.text, /class="mobile-nav"/);
  assert.match(home.text, /Read in:/, "the footer carries the locale picker");
  assert.match(home.text, /hi-IN/, "the Hindi locale is offered");
  assert.match(home.text, /Prices in INR/);
  assert.match(home.text, /\/deals/);
  assert.match(home.text, /\/bundles/);
  assert.match(home.text, /\/reviews/);
});

test("d: test-PSP checkout — place, pay, confirm paid; a second pay charges nothing twice", { skip: !hasDb && skipReason }, async () => {
  const orderId = await placeOrder();
  const confirmation = await request({ path: `/orders/${orderId}` });
  assert.equal(confirmation.status, 200);
  assert.match(confirmation.text, /Payment pending/);
  assert.match(confirmation.text, /\/pay/);
  assert.doesNotMatch(confirmation.text, /Payment is arranged after the order is placed/);
  const payPage = await request({ path: `/orders/${orderId}/pay` });
  assert.equal(payPage.status, 200);
  assert.match(payPage.text, /test payments only/);
  assert.match(payPage.text, /No real money moves/);
  const paid = await request({ method: "POST", path: `/orders/${orderId}/pay`, body: { outcome: "pay" } });
  assert.equal(paid.status, 303);
  assert.equal(paid.location, `/orders/${orderId}`);
  const done = await request({ path: `/orders/${orderId}` });
  assert.match(done.text, /Payment received \(test payment/);
  assert.match(done.text, /paid/);
  const db = await orderRow(orderId);
  assert.equal(db.order.status, "paid");
  assert.equal(db.intents.length, 1, "exactly one intent");
  assert.equal(db.intents[0].status, "captured");
  assert.equal(db.intents[0].amount_minor, db.order.total_minor, "captured exactly the order total");
  assert.equal(db.outboxPaid, 1, "one order.paid outbox message");
  // Paying again: already paid, nothing charged twice.
  const again = await request({ method: "POST", path: `/orders/${orderId}/pay`, body: { outcome: "pay" } });
  assert.equal(again.status, 303);
  const db2 = await orderRow(orderId);
  assert.equal(db2.intents.length, 1);
  assert.equal(db2.outboxPaid, 1);
});

test("d: a failed test payment retries without a duplicate charge", { skip: !hasDb && skipReason }, async () => {
  const orderId = await placeOrder();
  const failed = await request({ method: "POST", path: `/orders/${orderId}/pay`, body: { outcome: "fail" } });
  assert.equal(failed.status, 200);
  assert.match(failed.text, /failed — you have not been charged/);
  const mid = await orderRow(orderId);
  assert.equal(mid.order.status, "placed", "the order stays placed after a failed payment");
  assert.equal(mid.intents.length, 1);
  assert.equal(mid.intents[0].status, "failed");
  assert.equal(mid.outboxPaid, 0);
  const paid = await request({ method: "POST", path: `/orders/${orderId}/pay`, body: { outcome: "pay" } });
  assert.equal(paid.status, 303);
  const db = await orderRow(orderId);
  assert.equal(db.order.status, "paid");
  assert.equal(db.intents.length, 2, "one failed intent plus one captured intent");
  assert.equal(db.intents.filter((i) => i.status === "captured").length, 1, "exactly one capture");
  assert.equal(
    db.intents.filter((i) => i.status === "captured")[0].amount_minor,
    db.order.total_minor,
  );
  assert.equal(db.outboxPaid, 1);
});

test("d: without the test-PSP secret, paying is honestly unavailable — never a silent fallback", { skip: !hasDb && skipReason }, async () => {
  const orderId = await placeOrder();
  const saved = process.env.PSP_TEST_WEBHOOK_SECRET;
  delete process.env.PSP_TEST_WEBHOOK_SECRET;
  try {
    const res = await request({ method: "POST", path: `/orders/${orderId}/pay`, body: { outcome: "pay" } });
    assert.equal(res.status, 200);
    assert.match(res.text, /not configured/);
    const db = await orderRow(orderId);
    assert.equal(db.order.status, "placed");
    assert.equal(db.intents.length, 0);
  } finally {
    process.env.PSP_TEST_WEBHOOK_SECRET = saved;
  }
});

test("d: placing an order queues exactly one order-confirmation notification (idempotent)", { skip: !hasDb && skipReason }, async () => {
  // The notifications module landed in parallel (Builder C) with
  // the exact contract signature — verify the live queue path.
  const probe = await asOrg(ctx.app, orgId, async (c) => {
    const fakeId = randomUUID();
    const first = await queueOrderConfirmationNotification(c, orgId, {
      order: { id: fakeId, order_number: "ORD-999999", total_minor: 100, currency: "INR" },
      email: "probe@example.in",
      storeId,
    });
    const second = await queueOrderConfirmationNotification(c, orgId, {
      order: { id: fakeId, order_number: "ORD-999999", total_minor: 100, currency: "INR" },
      email: "probe@example.in",
      storeId,
    });
    const { rows } = await c.query("SELECT COUNT(*)::int AS n FROM notifications WHERE idempotency_key = $1", [
      `order_confirmation:${fakeId}`,
    ]);
    return { first, second, rows: rows[0].n };
  });
  assert.equal(probe.first.queued, true);
  assert.equal(probe.second.queued, true, "the second queue is the same row, not a second send");
  assert.equal(probe.rows, 1);
  const orderId = await placeOrder();
  const queued = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT recipient, payload FROM notifications WHERE template = 'order_confirmation' AND idempotency_key = $1",
      [`order_confirmation:${orderId}`],
    );
    return rows;
  });
  assert.equal(queued.length, 1, "one confirmation queued for the placed order");
  assert.equal(queued[0].recipient, "asha@example.in");
  assert.equal(queued[0].payload.orderId, orderId);
  const db = await orderRow(orderId);
  assert.equal(db.order.status, "placed");
});

test("d: the checkout page shows the payment step instead of the old copy", { skip: !hasDb && skipReason }, async () => {
  const html = renderCheckoutPage({
    store: { name: "Wave Store" },
    tokens: undefined,
    nav: [],
    legal: [],
    chrome: {},
    checkout: { session: { id: randomUUID(), total_minor: 2948, currency: "INR" }, lines: [] },
  });
  assert.match(html, /Payment — test mode/);
  assert.match(html, /No real money moves/);
  assert.doesNotMatch(html, /Payment is arranged after the order is placed/);
});
