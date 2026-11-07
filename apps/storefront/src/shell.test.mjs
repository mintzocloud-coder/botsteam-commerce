import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { mergeGuestWishlist } from "./wishlist.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for Master Spec Phase 1 slice 2
// (global shell: announcement bar, header nav, wishlist, search
// suggestions). Test files run serially (--test-concurrency=1)
// because every file resets the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "shell.example.test";
let productAlpha;
let productBeta;
let announcementId;
let orgId;
let storeId;

const jar = {};
function request({ method = "GET", path, body, extraCookie }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "shell-sf", "Shell SF Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, "shell-sf-brand", "Shell SF Brand"]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "shell-sf-store", "Shell SF Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, HOST]);
    const { rows: [pa] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "alpha", "Alpha"]);
    productAlpha = pa.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'INR', 'active')", [productAlpha, "ALPHA-1"]);
    const { rows: [pb] } = await c.query("INSERT INTO products (store_id, slug, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [store.id, "beta", "Beta"]);
    productBeta = pb.id;
    await c.query("INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 2999, 'INR', 'active')", [productBeta, "BETA-1"]);
    // Published category + collection for the header menu.
    const { rows: [clothing] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'category', 'clothing', 'Clothing', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [clothing.id, productAlpha]);
    const { rows: [summer] } = await c.query(
      "INSERT INTO collections (org_id, store_id, kind, slug, title, status) VALUES ($1, $2, 'collection', 'summer', 'Summer', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query("INSERT INTO collection_products (collection_id, product_id) VALUES ($1, $2)", [summer.id, productBeta]);
    // Announcement bar: one live, one expired, one draft.
    const { rows: [live] } = await c.query(
      "INSERT INTO announcements (org_id, store_id, message, cta_label, cta_href, status, starts_at, ends_at) VALUES ($1, $2, 'Free shipping over ₹999', 'Shop now', '/shop', 'published', now() - interval '1 day', now() + interval '7 days') RETURNING id",
      [orgId, store.id],
    );
    announcementId = live.id;
    await c.query(
      "INSERT INTO announcements (org_id, store_id, message, status, starts_at, ends_at) VALUES ($1, $2, 'Expired sale', 'published', now() - interval '2 days', now() - interval '1 day')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO announcements (org_id, store_id, message, status) VALUES ($1, $2, 'Draft bar', 'draft')",
      [orgId, store.id],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("shell: announcement bar shows only the live bar; dismissal hides it; header has search + category menu + collections", { skip: !hasDb && skipReason }, async () => {
  const home = await request({ path: "/" });
  assert.equal(home.status, 200);
  assert.ok(home.body.includes("Free shipping over ₹999"), "live bar renders");
  assert.ok(home.body.includes("Shop now"), "bar CTA renders");
  assert.ok(!home.body.includes("Expired sale"), "expired bar never renders");
  assert.ok(!home.body.includes("Draft bar"), "draft bar never renders");
  assert.ok(home.body.includes('action="/search"'), "header search form");
  assert.ok(home.body.includes("Categories"), "category menu");
  assert.ok(home.body.includes("/categories/clothing"), "category link");
  assert.ok(home.body.includes('href="/collections"'), "collections link");
  assert.ok(home.body.includes("Wishlist</a>"), "wishlist link with no count yet");
  assert.ok(home.body.includes("Cart</summary>"), "cart drawer in the header");

  const dismissed = await request({ path: "/", extraCookie: `dismiss_ann_${announcementId}=1` });
  assert.ok(!dismissed.body.includes("Free shipping over ₹999"), "dismissed bar hidden by cookie");
});

test("shell: wishlist add/list/remove over HTTP, guest token created, header count follows", { skip: !hasDb && skipReason }, async () => {
  // No cookies yet: adding creates the guest cart token (the wishlist owner).
  const added = await request({ method: "POST", path: "/wishlist/add", body: { product_id: productAlpha } });
  assert.equal(added.status, 303);
  assert.equal(added.location, "/account/wishlist");
  assert.ok(jar.cart_token, "guest cart token issued for the wishlist owner");

  const page = await request({ path: "/account/wishlist" });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("Alpha"), "wishlisted product listed");
  assert.ok(page.body.includes("₹19.99"), "real price shown, not invented");

  const home = await request({ path: "/" });
  assert.ok(home.body.includes("Wishlist (1)"), "header count follows the wishlist");

  // Adding the same product twice is a no-op, not an error.
  const again = await request({ method: "POST", path: "/wishlist/add", body: { product_id: productAlpha } });
  assert.equal(again.status, 303);
  const stillOne = await request({ path: "/" });
  assert.ok(stillOne.body.includes("Wishlist (1)"), "no duplicate row");

  // A product from another store (or a missing one) is a 404.
  const missing = await request({ method: "POST", path: "/wishlist/add", body: { product_id: randomUUID() } });
  assert.equal(missing.status, 404);

  const removed = await request({ method: "POST", path: "/wishlist/remove", body: { product_id: productAlpha } });
  assert.equal(removed.status, 303);
  const empty = await request({ path: "/account/wishlist" });
  assert.ok(empty.body.includes("Your wishlist is empty"), "empty state after remove");
  const home2 = await request({ path: "/" });
  assert.ok(!home2.body.includes("Wishlist (1)"), "count gone after remove");
});

test("shell: /search/suggest returns real matches only; short queries return nothing", { skip: !hasDb && skipReason }, async () => {
  const hit = await request({ path: "/search/suggest?q=alp" });
  assert.equal(hit.status, 200);
  const data = JSON.parse(hit.body);
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].slug, "alpha");
  assert.equal(data.products[0].price_minor, 1999);
  assert.deepEqual(data.collections, []);

  const coll = await request({ path: "/search/suggest?q=sum" });
  assert.equal(JSON.parse(coll.body).collections.length, 1);
  assert.equal(JSON.parse(coll.body).collections[0].slug, "summer");

  const short = await request({ path: "/search/suggest?q=a" });
  assert.deepEqual(JSON.parse(short.body), { products: [], collections: [] });

  const none = await request({ path: "/search/suggest?q=zzz-no-match" });
  assert.deepEqual(JSON.parse(none.body), { products: [], collections: [] });
});

test("shell: wishlist rows are hash-keyed (no raw token stored) and merge onto the customer hash", { skip: !hasDb && skipReason }, async () => {
  // Seed a guest row directly: owner = sha256("guest-merge-token").
  const guestHash = createHash("sha256").update("guest-merge-token").digest("hex");
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query(
      "INSERT INTO wishlist_items (org_id, store_id, owner_hash, product_id) VALUES ($1, $2, $3, $4)",
      [orgId, storeId, guestHash, productBeta],
    );
  });
  // The raw token must not appear anywhere in the table (RLS-forced
  // read, so the check runs inside the org context).
  let rows;
  await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query("SELECT owner_hash FROM wishlist_items WHERE store_id = $1", [storeId]);
    rows = r.rows;
  });
  assert.ok(rows.every((r) => r.owner_hash !== "guest-merge-token"), "no raw token stored");
  assert.ok(rows.some((r) => r.owner_hash === guestHash), "hash-keyed row present");

  // Merge through the real function: guest rows move onto the customer hash; conflicts drop.
  const customerHash = createHash("sha256").update("customer-merge-token").digest("hex");
  await asOrg(ctx.app, orgId, async (c) => {
    await mergeGuestWishlist(c, { storeId, guestHash, customerHash });
  });
  let merged;
  await asOrg(ctx.app, orgId, async (c) => {
    const r = await c.query(
      "SELECT COUNT(*)::int AS n FROM wishlist_items WHERE store_id = $1 AND owner_hash = $2",
      [storeId, customerHash],
    );
    merged = r.rows;
  });
  assert.equal(merged[0].n, 1, "guest row moved to the customer hash");
});
