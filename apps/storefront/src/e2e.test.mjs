import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { createApiServer } from "../../api/src/server.mjs";
import { createClient } from "../../api/src/sdk.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// End-to-end proof for P2-12: two distinct branded stores built
// from the template (the P2-09 wizard), published through the P2-11
// revisions, and run through the whole guest journey on their own
// domains — with cross-store isolation asserted at every step.
// Both servers (API + storefront) run for real against the same
// Postgres; nothing is mocked. Test files run serially (root test
// script: --test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
let api;
let apiClient;
let storefront;
let sfPort;
let orgId;
let ownerToken;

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

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  api = createApiServer(ctx.app);
  const address = await api.listen(0);
  apiClient = createClient(`http://127.0.0.1:${address.port}`);
  storefront = createStorefrontServer(ctx.app);
  sfPort = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "e2e", "E2E Org"]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomBytes(32).toString("hex");
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (api) await api.close();
  if (ctx) await teardownTestDb(ctx);
});

// Per-host cookie jar (cart_token, customer_token).
const jars = {};
function request({ host, method = "GET", path, body, extraCookie }) {
  const cookies = { ...(jars[host] ?? {}) };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: sfPort, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jars[host] = jars[host] ?? {};
          jars[host][k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** The whole store-from-template journey for one brand. Returns the facts the isolation checks need. */
async function runStoreJourney({ brand, slug, name, hostname, product }) {
  // 1. The wizard builds the store from the template: brand + store
  //    (draft) + primary domain + default theme + draft home page +
  //    the four legal pages as template drafts, one transaction.
  const created = await apiClient.createStore(ownerToken, {
    brand_name: brand,
    slug,
    name,
    default_currency: "INR",
    hostname,
  });
  assert.equal(created.store.status, "draft");
  assert.equal(created.store.domains.length, 1);
  assert.equal(created.store.domains[0].hostname, hostname);
  assert.equal(created.store.domains[0].verified_at, null);
  assert.deepEqual(created.store.pages.map((p) => p.slug).sort(), ["faq", "home", "privacy", "returns", "terms"]);
  assert.ok(created.store.pages.every((p) => p.status === "draft"));
  const storeId = created.store.id;

  // 1b. P3-02: the store ships to IN at a 0 rate (the E2E's journey
  //     math is covered by the pricing unit tests; the rule exists so
  //     placement can price at all — no rule means no order). Created
  //     through the owner API, the same route a real owner uses.
  const shippingRule = await apiClient.createShippingRule(ownerToken, storeId, {
    country: "IN",
    rate_minor: 0,
    currency: "INR",
  });
  assert.equal(shippingRule.country, "IN");
  assert.equal(shippingRule.rate_minor, 0);

  // 2. The domain is verified (in production this is DNS; the test
  //    marks the row verified the way every storefront test seeds
  //    it). Until then the store does not route at all.
  const beforeVerify = await request({ host: hostname, path: "/" });
  assert.equal(beforeVerify.status, 404);
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE domains SET verified_at = now() WHERE store_id = $1", [storeId]);
  });

  // 3. Products (seeded in the DB — there is no product-create API
  //    in v1; the E2E is about the store journey, not catalog admin).
  const variantId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [brandRow] } = await c.query("SELECT brand_id FROM stores WHERE id = $1", [storeId]);
    const { rows: [p] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
      [storeId, brandRow.brand_id, product.slug, product.name],
    );
    const { rows: [v] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'INR', 'active') RETURNING id",
      [p.id, product.sku, product.priceMinor],
    );
    return v.id;
  });

  // 4. Before publishing, the template is not live: the home falls
  //    back to a default storefront and the legal pages are 404s.
  const draftHome = await request({ host: hostname, path: "/" });
  assert.equal(draftHome.status, 200);
  assert.doesNotMatch(draftHome.body, /Template — edit before publishing/);
  const draftTerms = await request({ host: hostname, path: "/p/terms" });
  assert.equal(draftTerms.status, 404);

  // 5. Launch: publish the template pages through the API, then
  //    snapshot the live site as revision 1 and publish it.
  //    Publishing pages first matters — a revision snapshots their
  //    statuses, so a revision captured while they are drafts would
  //    un-publish them when it is published.
  const { rows: pages } = await asOrg(ctx.app, orgId, async (c) =>
    c.query("SELECT id FROM pages WHERE org_id = $1 AND store_id = $2", [orgId, storeId]),
  );
  assert.equal(pages.length, 5);
  for (const { id } of pages) await apiClient.publishPage(ownerToken, storeId, id);
  const rev = await apiClient.createRevision(ownerToken, storeId, { note: "Launch" });
  assert.equal(rev.revision_number, 1);
  const published = await apiClient.publishRevision(ownerToken, storeId, rev.id);
  assert.equal(published.status, "published");

  const home = await request({ host: hostname, path: "/" });
  assert.equal(home.status, 200);
  assert.match(home.body, new RegExp(`<h1>${name}</h1>`));
  assert.match(home.body, /Template — edit before publishing/);
  assert.match(home.body, new RegExp(`<link rel="canonical" href="https://${hostname}/">`));
  const terms = await request({ host: hostname, path: "/p/terms" });
  assert.equal(terms.status, 200);
  assert.match(terms.body, /Template text — replace this with your store&#39;s terms of service before publishing\./);
  const privacy = await request({ host: hostname, path: "/p/privacy" });
  assert.equal(privacy.status, 200);

  // 6. Shop + product page + SEO surfaces.
  const shop = await request({ host: hostname, path: "/shop" });
  assert.equal(shop.status, 200);
  assert.match(shop.body, new RegExp(product.name));
  const pdp = await request({ host: hostname, path: `/products/${product.slug}` });
  assert.equal(pdp.status, 200);
  assert.match(pdp.body, /"@type":"Product"/);
  assert.match(pdp.body, new RegExp(`<link rel="canonical" href="https://${hostname}/products/${product.slug}">`));
  const sitemap = await request({ host: hostname, path: "/sitemap.xml" });
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.body, new RegExp(`<loc>https://${hostname}/products/${product.slug}</loc>`));
  assert.match(sitemap.body, new RegExp(`<loc>https://${hostname}/p/terms</loc>`));
  const robots = await request({ host: hostname, path: "/robots.txt" });
  assert.equal(robots.status, 200);
  assert.match(robots.body, new RegExp(`Sitemap: https://${hostname}/sitemap\\.xml`));

  // 7. Guest journey: add to cart, checkout, place the order,
  //    confirmation, account.
  const added = await request({ host: hostname, method: "POST", path: "/cart/add", body: { variant_id: variantId, quantity: 2 } });
  assert.equal(added.status, 303);
  const cart = await request({ host: hostname, path: "/cart" });
  assert.equal(cart.status, 200);
  assert.match(cart.body, new RegExp(product.name));
  const initiated = await request({ host: hostname, method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(initiated.status, 303);
  assert.match(initiated.location, /^\/checkout\//);
  const checkoutPage = await request({ host: hostname, path: initiated.location });
  assert.equal(checkoutPage.status, 200);
  const placed = await request({ host: hostname, method: "POST", path: `${initiated.location}/place`, body: DETAILS });
  assert.equal(placed.status, 303);
  assert.match(placed.location, /^\/orders\//);
  const orderId = placed.location.split("/")[2];
  const confirmation = await request({ host: hostname, path: placed.location });
  assert.equal(confirmation.status, 200);
  assert.match(confirmation.body, /ORD-\d{6}/);
  const account = await request({ host: hostname, path: "/account" });
  assert.equal(account.status, 200);
  assert.match(account.body, /ORD-\d{6}/);

  // 8. Redirects + flags on the live store.
  await apiClient.createRedirect(ownerToken, storeId, { source_path: "/old-deal", target_path: "/shop", status_code: 301 });
  const redirected = await request({ host: hostname, path: "/old-deal" });
  assert.equal(redirected.status, 301);
  assert.equal(redirected.location, "/shop");
  await apiClient.setFlag(ownerToken, storeId, "contact-form", { enabled: false });
  const contactOff = await request({ host: hostname, path: "/contact" });
  assert.match(contactOff.body, /The contact form is currently unavailable/);
  await apiClient.setFlag(ownerToken, storeId, "contact-form", { enabled: true });
  const contactOn = await request({ host: hostname, path: "/contact" });
  assert.match(contactOn.body, /<form method="post" action="\/contact">/);

  return { storeId, hostname, orderId, cartCookie: `cart_token=${jars[hostname]?.cart_token ?? ""}`, product };
}

test("p2-12: two distinct stores from the template pass the full journey, isolated from each other", { skip: !hasDb && skipReason }, async () => {
  const atlas = await runStoreJourney({
    brand: "Atlas Outdoors",
    slug: "atlas-outdoors",
    name: "Atlas Outdoors",
    hostname: "atlas.example.test",
    product: { slug: "atlas-tent", name: "Atlas Tent", sku: "ATLAS-TENT-1", priceMinor: 4999 },
  });
  const beacon = await runStoreJourney({
    brand: "Beacon Home",
    slug: "beacon-home",
    name: "Beacon Home",
    hostname: "beacon.example.test",
    product: { slug: "beacon-lamp", name: "Beacon Lamp", sku: "BEACON-LAMP-1", priceMinor: 2999 },
  });

  // Isolation: neither store leaks into the other — catalog,
  // sitemap, cart, order, revisions.
  const atlasShop = await request({ host: atlas.hostname, path: "/shop" });
  assert.match(atlasShop.body, /Atlas Tent/);
  assert.doesNotMatch(atlasShop.body, /Beacon Lamp/);
  const beaconShop = await request({ host: beacon.hostname, path: "/shop" });
  assert.match(beaconShop.body, /Beacon Lamp/);
  assert.doesNotMatch(beaconShop.body, /Atlas Tent/);

  const atlasSitemap = await request({ host: atlas.hostname, path: "/sitemap.xml" });
  assert.doesNotMatch(atlasSitemap.body, /beacon\.example\.test/);
  const beaconSitemap = await request({ host: beacon.hostname, path: "/sitemap.xml" });
  assert.doesNotMatch(beaconSitemap.body, /atlas\.example\.test/);

  const foreignCart = await request({ host: beacon.hostname, path: "/cart", extraCookie: atlas.cartCookie });
  assert.equal(foreignCart.status, 200);
  assert.doesNotMatch(foreignCart.body, /Atlas Tent/);
  const foreignOrder = await request({ host: beacon.hostname, path: `/orders/${atlas.orderId}`, extraCookie: atlas.cartCookie });
  assert.equal(foreignOrder.status, 404);

  const atlasRevs = await apiClient.listRevisions(ownerToken, atlas.storeId);
  const beaconRevs = await apiClient.listRevisions(ownerToken, beacon.storeId);
  assert.equal(atlasRevs.revisions.length, 1);
  assert.equal(beaconRevs.revisions.length, 1);
  assert.equal(atlasRevs.revisions[0].status, "published");
  assert.equal(beaconRevs.revisions[0].status, "published");

  // Publishing a new revision for Atlas changes Atlas only: the
  // terms page title moves on Atlas and stays put on Beacon.
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE pages SET title = 'Terms of Atlas' WHERE store_id = $1 AND slug = 'terms'", [atlas.storeId]);
  });
  const rev2 = await apiClient.createRevision(ownerToken, atlas.storeId, { note: "Atlas terms title" });
  await apiClient.publishRevision(ownerToken, atlas.storeId, rev2.id);
  const atlasRevs2 = await apiClient.listRevisions(ownerToken, atlas.storeId);
  assert.equal(atlasRevs2.revisions.length, 2);
  const beaconRevs2 = await apiClient.listRevisions(ownerToken, beacon.storeId);
  assert.equal(beaconRevs2.revisions.length, 1);
  const atlasTerms = await request({ host: atlas.hostname, path: "/p/terms" });
  assert.match(atlasTerms.body, /<title>Terms of Atlas — Atlas Outdoors<\/title>/);
  const beaconTerms = await request({ host: beacon.hostname, path: "/p/terms" });
  assert.match(beaconTerms.body, /<title>Terms of Service — Beacon Home<\/title>/);
  assert.doesNotMatch(beaconTerms.body, /Terms of Atlas/);
  const beaconHome = await request({ host: beacon.hostname, path: "/" });
  assert.match(beaconHome.body, /<h1>Beacon Home<\/h1>/);
});
