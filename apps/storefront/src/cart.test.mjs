import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-05. Test files run serially
// (root test script: --test-concurrency=1) because every file resets
// the same disposable database.

let ctx;
let storefront;
let port;
const HOST = "cart.example.test";
const OTHER_HOST = "other.example.test";
let orgA;
let widgetS;
let widgetL;
let gadget;
let otherVariant;

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug, host] of [
    [orgA, "cart", HOST],
    [orgB, "other", OTHER_HOST],
  ]) {
    await asOrg(ctx.app, orgId, async (c) => {
      await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
      const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
        orgId,
        `${slug}-brand`,
        `${slug} Brand`,
      ]);
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
        [orgId, brand.id, `${slug}-store`, `${slug} Store`],
      );
      await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
        store.id,
        host,
      ]);
      if (slug === "cart") {
        const { rows: [widget] } = await c.query(
          "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'widget', 'Widget One', 'active') RETURNING id",
          [store.id, brand.id],
        );
        for (const [sku, price] of [
          ["WIDGET-S", 1999],
          ["WIDGET-L", 2499],
        ]) {
          const { rows: [v] } = await c.query(
            "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
            [widget.id, sku, price],
          );
          if (sku === "WIDGET-S") widgetS = v.id;
          else widgetL = v.id;
        }
        const { rows: [g] } = await c.query(
          "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'gadget', 'Gadget Two', 'active') RETURNING id",
          [store.id, brand.id],
        );
        const { rows: [gv] } = await c.query(
          "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
          [g.id, "GADGET-1", 2999],
        );
        gadget = gv.id;
      } else {
        const { rows: [p] } = await c.query(
          "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'other', 'Other Thing', 'active') RETURNING id",
          [store.id, brand.id],
        );
        const { rows: [v] } = await c.query(
          "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
          [p.id, "OTHER-1", 999],
        );
        otherVariant = v.id;
      }
    });
  }
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

const jar = {};
function request({ host, method = "GET", path, body }) {
  const headers = { host };
  if (jar[host]) headers.cookie = jar[host];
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
        const sc = res.headers["set-cookie"];
        if (sc) {
          const m = /cart_token=([^;]+)/.exec(Array.isArray(sc) ? sc[0] : sc);
          if (m) jar[host] = `cart_token=${m[1]}`;
        }
        resolve({ status: res.statusCode, location: res.headers.location, text: data });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("p2-05: an empty cart page, and the PDP carries an add-to-cart form", { skip: !hasDb && skipReason }, async () => {
  const empty = await request({ host: HOST, path: "/cart" });
  assert.equal(empty.status, 200);
  assert.match(empty.text, /Your cart is empty/);
  assert.equal(jar[HOST], undefined, "no cart cookie before anything is added");
  const pdp = await request({ host: HOST, path: "/products/widget" });
  assert.match(pdp.text, /action="\/cart\/add"/);
  assert.match(pdp.text, /name="variant_id"/);
});

test("p2-05: add merges quantities, the cart totals from the DB price", { skip: !hasDb && skipReason }, async () => {
  const add = await request({ host: HOST, method: "POST", path: "/cart/add", body: { variant_id: widgetS, quantity: "2" } });
  assert.equal(add.status, 303);
  assert.equal(add.location, "/cart");
  assert.ok(jar[HOST], "the add sets the cart cookie");
  const cart1 = await request({ host: HOST, path: "/cart" });
  assert.match(cart1.text, /Widget One/);
  assert.match(cart1.text, /value="2"/);
  assert.match(cart1.text, /₹39\.98/);
  const addAgain = await request({ host: HOST, method: "POST", path: "/cart/add", body: { variant_id: widgetS, quantity: "1" } });
  assert.equal(addAgain.status, 303);
  const cart2 = await request({ host: HOST, path: "/cart" });
  assert.match(cart2.text, /value="3"/, "the same variant merges instead of failing");
  assert.match(cart2.text, /₹59\.97/);
  const addGadget = await request({ host: HOST, method: "POST", path: "/cart/add", body: { variant_id: gadget, quantity: "1" } });
  assert.equal(addGadget.status, 303);
  const cart3 = await request({ host: HOST, path: "/cart" });
  assert.match(cart3.text, /Gadget Two/);
  assert.match(cart3.text, /Total: ₹89\.96/);
});

test("p2-05: update and remove change the cart; bad adds are refused", { skip: !hasDb && skipReason }, async () => {
  const cart = await request({ host: HOST, path: "/cart" });
  const lineId = /\/cart\/items\/([0-9a-f-]{36})\/update/.exec(cart.text)?.[1];
  assert.ok(lineId, "a line id is on the page");
  const updated = await request({ host: HOST, method: "POST", path: `/cart/items/${lineId}/update`, body: { quantity: "1" } });
  assert.equal(updated.status, 303);
  const cart1 = await request({ host: HOST, path: "/cart" });
  assert.match(cart1.text, /Total: ₹49\.98/, "1 x 19.99 + 1 x 29.99");
  const removed = await request({ host: HOST, method: "POST", path: `/cart/items/${lineId}/remove`, body: {} });
  assert.equal(removed.status, 303);
  const cart2 = await request({ host: HOST, path: "/cart" });
  assert.doesNotMatch(cart2.text, /Widget One/);
  assert.match(cart2.text, /Gadget Two/);
  for (const body of [
    { variant_id: randomUUID(), quantity: "1" },
    { variant_id: gadget, quantity: "0" },
    { variant_id: otherVariant, quantity: "1" },
  ]) {
    const bad = await request({ host: HOST, method: "POST", path: "/cart/add", body });
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  const unchanged = await request({ host: HOST, path: "/cart" });
  assert.match(unchanged.text, /Gadget Two/);
  assert.doesNotMatch(unchanged.text, /Widget One/);
});

test("p2-05: a cart cookie from one store opens nothing in another store", { skip: !hasDb && skipReason }, async () => {
  jar[OTHER_HOST] = jar[HOST];
  const other = await request({ host: OTHER_HOST, path: "/cart" });
  assert.equal(other.status, 200);
  assert.match(other.text, /Your cart is empty/, "store B sees no cart from store A's cookie");
  delete jar[OTHER_HOST];
});

test("p2-05: checkout initiation creates the session and is idempotent", { skip: !hasDb && skipReason }, async () => {
  const first = await request({ host: HOST, method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(first.status, 303);
  assert.match(first.location, /^\/checkout\/[0-9a-f-]{36}$/);
  const checkoutId = first.location.split("/")[2];
  const row = await asOrg(ctx.app, orgA, async (c) => {
    const { rows } = await c.query("SELECT id, status, total_minor FROM checkout_sessions WHERE id = $1", [checkoutId]);
    return rows[0];
  });
  assert.ok(row, "the checkout session exists in the DB");
  assert.equal(row.status, "created");
  assert.equal(row.total_minor, 2999, "the trigger-maintained total");
  const second = await request({ host: HOST, method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(second.status, 303);
  assert.equal(second.location, first.location, "the second initiation returns the same checkout");
});
