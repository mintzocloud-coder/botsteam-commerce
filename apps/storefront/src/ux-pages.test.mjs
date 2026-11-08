import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { priceCheckout } from "../../../packages/commerce-core/src/pricing.mjs";

// Real-HTTP tests for the §36 delight UX: facets, comparison, the
// concierge quiz, shoppable video, the bundle add, the PWA assets,
// and the §39 event taxonomy over real HTTP.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
let ctx;
let storefront;
let port;
const HOST = "ux.example.test";
let orgId;
let ownerToken;
let storeId;
let productIds = {};
let variantIds = {};
let videoId;
let bundleId;

function rawRequest({ method = "GET", path }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers: { host: HOST } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function eventCount(type) {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT count(*)::int AS n FROM analytics_facts WHERE org_id = $1 AND event_type = $2", [orgId, type]);
    return row.n;
  });
}

async function seedOrder(c, store, variant, price) {
  const tokenHash = (v) => createHash("sha256").update(v).digest("hex");
  const { rows: [cart] } = await c.query(
    "INSERT INTO carts (store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 day') RETURNING id",
    [store.id, tokenHash(`ux-pages-${randomUUID()}`)],
  );
  const { rows: [quote] } = await c.query(
    "INSERT INTO price_quotes (variant_id, unit_price_minor, currency, valid_until) VALUES ($1, $2, 'USD', now() + interval '1 hour') RETURNING id",
    [variant.id, price],
  );
  await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, 'USD')", [cart.id, variant.id, 1, price]);
  const { rows: [checkout] } = await c.query("INSERT INTO checkout_sessions (cart_id, currency, expires_at) VALUES ($1, 'USD', now() + interval '1 hour') RETURNING id", [cart.id]);
  await c.query("INSERT INTO checkout_lines (checkout_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [checkout.id, variant.id, quote.id, 1, price]);
  const priced = await priceCheckout(c, { checkoutId: checkout.id, country: "US" });
  const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
  const { rows: [order] } = await c.query(
    "INSERT INTO merchant_orders (store_id, checkout_id, order_number, status, currency, freight_minor, tax_minor, discount_minor, price_quote_id) VALUES ($1, $2, $3, 'placed', 'USD', $4, $5, $6, $7) RETURNING id",
    [store.id, checkout.id, `ORD-${String(seq.n).padStart(6, "0")}`, priced.freightMinor, priced.taxMinor, priced.discountMinor, priced.id],
  );
  await c.query("INSERT INTO merchant_order_lines (order_id, variant_id, quote_id, quantity, unit_price_minor, currency) VALUES ($1, $2, $3, $4, $5, 'USD')", [order.id, variant.id, quote.id, 1, price]);
  return order.id;
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "ux-pages-org", "UX Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'ux-pages-brand', 'UX Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'ux-pages-store', 'UX Pages Store', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const cats = {};
    for (const [key, title] of [["tees", "Tees"], ["mugs", "Mugs"]]) {
      const { rows: [cat] } = await c.query(
        "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', $3, $4, 'published') RETURNING id",
        [orgId, store.id, key, title],
      );
      cats[key] = cat;
    }
    // P1 tees 999 (5★, stock 10), P2 tees 1999 (stock 0), P3 mugs 499
    // (untracked), P4 mugs 2999 (5 reserved of 5), P5 tees 1499 (stock 3).
    for (const [key, cat, price] of [["p1", "tees", 999], ["p2", "tees", 1999], ["p3", "mugs", 499], ["p4", "mugs", 2999], ["p5", "tees", 1499]]) {
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
        [store.id, brand.id, `ux-pages-${key}`, `UX Pages ${key.toUpperCase()}`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [product.id, `UX-PAGES-${key.toUpperCase()}`, price],
      );
      await c.query("INSERT INTO collection_products (collection_id, product_id, position) VALUES ($1, $2, 1)", [cats[cat].id, product.id]);
      productIds[key] = product.id;
      variantIds[key] = variant.id;
    }
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'UX Pages Supplier', 'test') RETURNING id", [orgId]);
    for (const [key, available, reserved] of [["p1", 10, 0], ["p2", 0, 0], ["p4", 5, 5], ["p5", 3, 0]]) {
      await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, $4, $5)", [orgId, variantIds[key], supplier.id, available, reserved]);
    }
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    // One verified 5★ review for P1, via a real order.
    const orderId = await seedOrder(c, store, { id: variantIds.p1 }, 999);
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `ux-pages-${randomUUID()}@example.test`, "UX Pages Buyer"]);
    await c.query(
      "INSERT INTO reviews (org_id, store_id, product_id, customer_id, order_id, rating, body, status) VALUES ($1, $2, $3, $4, $5, 5, 'Great product.', 'approved')",
      [orgId, store.id, productIds.p1, customer.id, orderId],
    );
    // An approved bundle (P1 + P2) and a published video (P1).
    const { rows: [bundle] } = await c.query(
      "INSERT INTO d2c_bundles (org_id, store_id, name, member_variant_ids, set_price_minor, source, status) VALUES ($1, $2, 'UX Pages P1 + P2', $3::jsonb, 2698, 'auto', 'approved') RETURNING id",
      [orgId, store.id, JSON.stringify([variantIds.p1, variantIds.p2])],
    );
    bundleId = bundle.id;
    const { rows: [video] } = await c.query(
      "INSERT INTO ux_product_videos (org_id, store_id, product_id, video_url, title, caption, status) VALUES ($1, $2, $3, 'https://cdn.example.test/ux-p1.mp4', 'How it fits', '30 seconds, muted first', 'published') RETURNING id",
      [orgId, store.id, productIds.p1],
    );
    videoId = video.id;
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("ux pages: facets + compare + quiz + video + bundle + PWA + §39 events over real HTTP", { skip: !hasDb && skipReason }, async () => {
  // Facets on /shop, with real counts from the seed.
  const shop = await request({ path: "/shop" });
  assert.equal(shop.status, 200);
  assert.match(shop.body, /Tees \(3\)/);
  assert.match(shop.body, /Mugs \(2\)/);
  assert.match(shop.body, /In stock \(3\)/);
  assert.match(shop.body, /Out of stock \(2\)/);
  assert.match(shop.body, /4★ &amp; up \(1\)/);
  assert.match(shop.body, /manifest\.webmanifest/);
  assert.match(shop.body, /Compare/);
  assert.match(shop.body, /Gift quiz/);

  // A category filter narrows the listing and records filter_applied.
  const beforeFilter = await eventCount("filter_applied");
  const tees = await request({ path: "/shop?category=tees" });
  assert.equal(tees.status, 200);
  assert.match(tees.body, /UX Pages P1/);
  assert.match(tees.body, /UX Pages P2/);
  assert.match(tees.body, /UX Pages P5/);
  assert.doesNotMatch(tees.body, /UX Pages P3/);
  assert.equal(await eventCount("filter_applied"), beforeFilter + 1, "one filter_applied per filtered listing");

  // A search records search_submitted.
  const beforeSearch = await eventCount("search_submitted");
  const search = await request({ path: "/search?q=UX%20Pages%20P1" });
  assert.equal(search.status, 200);
  assert.match(search.body, /UX Pages P1/);
  assert.equal(await eventCount("search_submitted"), beforeSearch + 1);

  // The PDP shows the published video + the approved bundle, and
  // records bundle_viewed.
  const beforeBundle = await eventCount("bundle_viewed");
  const pdp = await request({ path: "/products/ux-pages-p1" });
  assert.equal(pdp.status, 200);
  assert.match(pdp.body, /data-video-id/);
  assert.match(pdp.body, /Buy together/);
  assert.match(pdp.body, /Add to compare/);
  assert.equal(await eventCount("bundle_viewed"), beforeBundle + 1);

  // Selecting a variant records variant_selected.
  const beforeVariant = await eventCount("variant_selected");
  const pdpVariant = await request({ path: `/products/ux-pages-p1?variant=${variantIds.p1}` });
  assert.equal(pdpVariant.status, 200);
  assert.equal(await eventCount("variant_selected"), beforeVariant + 1);

  // Playing the video records video_engaged.
  const beforeVideo = await eventCount("video_engaged");
  const engaged = await request({ method: "POST", path: `/videos/${videoId}/engaged` });
  assert.equal(engaged.status, 204);
  assert.equal(await eventCount("video_engaged"), beforeVideo + 1);

  // Comparison: add four, the fifth is refused, remove frees a slot.
  for (const key of ["p1", "p2", "p3", "p4"]) {
    const added = await request({ method: "POST", path: "/compare/add", body: { product_id: productIds[key] } });
    assert.equal(added.status, 303, `adding ${key} redirects to /compare`);
    assert.equal(added.location, "/compare");
  }
  const full = await request({ method: "POST", path: "/compare/add", body: { product_id: productIds.p5 } });
  assert.equal(full.status, 400, "the fifth product is refused");
  assert.match(full.body, /at most 4/);
  const compare = await request({ path: "/compare" });
  assert.equal(compare.status, 200);
  assert.match(compare.body, /UX Pages P1/);
  assert.match(compare.body, /In stock/);
  assert.match(compare.body, /Out of stock/);
  const removed = await request({ method: "POST", path: "/compare/remove", body: { product_id: productIds.p2 } });
  assert.equal(removed.status, 303);
  const compareAfter = await request({ path: "/compare" });
  assert.doesNotMatch(compareAfter.body, /UX Pages P2/);

  // The bundle adds both members to the cart and records bundle_added.
  const beforeBundleAdd = await eventCount("bundle_added");
  const bundleAdded = await request({ method: "POST", path: `/cart/bundles/${bundleId}/add` });
  assert.equal(bundleAdded.status, 303);
  assert.equal(bundleAdded.location, "/cart");
  assert.equal(await eventCount("bundle_added"), beforeBundleAdd + 1);
  const cart = await request({ path: "/cart" });
  assert.match(cart.body, /UX Pages P1/);
  assert.match(cart.body, /UX Pages P2/);

  // The quiz: budget 15 (major) + tees matches P1 and P5, not P2.
  const quizForm = await request({ path: "/quiz" });
  assert.equal(quizForm.status, 200);
  assert.match(quizForm.body, /Find the right gift/);
  const quiz = await request({ method: "POST", path: "/quiz", body: { recipient: "someone_else", occasion: "birthday", budget: "15", category: "tees" } });
  assert.equal(quiz.status, 200);
  assert.match(quiz.body, /UX Pages P1/);
  assert.match(quiz.body, /UX Pages P5/);
  // The cart drawer in the header still lists P2 (added by the bundle
  // step above), so check only the results section.
  const matchesSection = quiz.body.slice(quiz.body.indexOf("<h2>Matches"));
  assert.doesNotMatch(matchesSection, /UX Pages P2/);
  const quizEmpty = await request({ method: "POST", path: "/quiz", body: { recipient: "myself", occasion: "festival", budget: "1", category: "mugs" } });
  assert.equal(quizEmpty.status, 200);
  assert.match(quizEmpty.body, /No matches/);

  // PWA assets: manifest, service worker, icons, offline page.
  const manifest = await request({ path: "/manifest.webmanifest" });
  assert.equal(manifest.status, 200);
  const manifestJson = JSON.parse(manifest.body);
  assert.equal(manifestJson.name, "UX Pages Store");
  assert.equal(manifestJson.icons.length, 2);
  const sw = await request({ path: "/sw.js" });
  assert.equal(sw.status, 200);
  assert.match(sw.body, /storefront-pwa-v1/);
  const icon = await rawRequest({ path: "/icons/icon-192.png" });
  assert.equal(icon.status, 200);
  assert.equal(icon.headers["content-type"], "image/png");
  assert.equal(icon.body.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "a real PNG signature");
  const offline = await request({ path: "/offline" });
  assert.equal(offline.status, 200);
  assert.match(offline.body, /You are offline/);

  // The contact form records support_contacted.
  const beforeContact = await eventCount("support_contacted");
  const contact = await request({ method: "POST", path: "/contact", body: { name: "UX Buyer", email: "buyer@example.test", message: "Do you ship to India?" } });
  assert.equal(contact.status, 200);
  assert.match(contact.body, /Thank you/);
  assert.equal(await eventCount("support_contacted"), beforeContact + 1);

  // Admin videos: create (draft), approve, publish — then it renders.
  const adminPage = await asAdminPath(`/admin/videos?store=${storeId}`);
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.body, /Shoppable video/);
  const created = await asAdminPath("/admin/videos", "POST", { store_id: storeId, product_id: productIds.p3, video_url: "https://cdn.example.test/ux-p3.mp4", title: "Mug in hand" });
  assert.equal(created.status, 303);
  const listAfter = await asAdminPath(`/admin/videos?store=${storeId}`);
  assert.match(listAfter.body, /Mug in hand/);
  assert.match(listAfter.body, /draft/);
  const newVideoId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT id FROM ux_product_videos WHERE product_id = $1", [productIds.p3]);
    return row.id;
  });
  const approved = await asAdminPath(`/admin/videos/${newVideoId}/approve`, "POST");
  assert.equal(approved.status, 303);
  const published = await asAdminPath(`/admin/videos/${newVideoId}/publish`, "POST");
  assert.equal(published.status, 303);
  const pdpP3 = await request({ path: "/products/ux-pages-p3" });
  assert.equal(pdpP3.status, 200);
  assert.match(pdpP3.body, /Mug in hand/);
});
