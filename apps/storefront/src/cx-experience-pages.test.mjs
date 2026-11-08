// Real-Postgres + real-HTTP integration tests for Wave 0063
// (CX experience admin + storefront surface, gap #1 zero-due
// orders, gap #2 pricier size exchanges).
//
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0063_integration node --test apps/storefront/src/cx-experience-pages.test.mjs
//
// Test files run serially because every file resets the same
// disposable database. DO NOT run concurrently with other
// DB-backed suites: setupTestDb drops every table.
//
// Test PNGs are generated IN this file (deflate raw RGB scanlines
// + PNG chunk framing) — no fixture file is needed. Candidate
// media fetches are stubbed with an injectable fetcher, so no
// test does any network I/O.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { createCsrfToken } from "./csrf.mjs";
import { createCustomerSession } from "./account.mjs";
import {
  createLoyaltyProgram,
  activateLoyaltyProgram,
  purchaseGiftCard,
  earnPointsForOrder,
  getLoyaltyAccount,
  createReferralCode,
  getStoreCreditBalance,
  grantStoreCredit,
} from "../../../packages/commerce-core/src/cx-loyalty.mjs";
import {
  createCreator,
  submitCreatorContent,
  approveCreatorContent,
  generatePayoutStatement,
} from "../../../packages/commerce-core/src/cx-creators.mjs";
import { createAffiliate, approveAffiliate } from "../../../packages/commerce-core/src/mv.mjs";
import {
  createReturnRequest,
  transitionReturn,
} from "../../../packages/commerce-core/src/cx-returns.mjs";
import {
  requestSizeExchange,
  getSizeReturnRates,
} from "../../../packages/commerce-core/src/cx-sizing.mjs";
import { confirmZeroDueOrderPaid } from "../../../packages/commerce-core/src/order-capture.mjs";
import { createRole, grantPermission, assignRole, hasPermission } from "../../../packages/commerce-core/src/rbac.mjs";
import { runVisualSearchForPage, resolveAbandonedCart } from "./cx-experience-pages.mjs";
import { getTestProvider } from "./checkout.mjs";

  process.env.PSP_TEST_WEBHOOK_SECRET = "test-only-wave0060-secret";
process.env.CSRF_SECRET = "test-csrf-secret";

let ctx;
let storefront;
let port;
const HOST = "cx63.example.test";
let orgId;
let storeId;
let brandId;
let ownerToken;
let memberToken;
let ownerMemberId;
let memberMemberId;
let teeId;
let widgetId;
let teeS;
let teeM;
let teeL;
let widgetVariant;
let customerId;
let customerToken;
let otherCustomerId;
let otherCustomerToken;

const DETAILS = {
  name: "Asha Patel",
  email: "asha@example.test",
  phone: "9876543210",
  line1: "12 MG Road",
  line2: "",
  city: "Surat",
  state: "Gujarat",
  postal_code: "395001",
  country: "US",
};

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "cx63-org", "CX63 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId, "cx63-brand", "CX63 Brand",
    ]);
    brandId = brand.id;
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "cx63-store", "CX63 Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id, HOST,
    ]);
    // Tee with a Size option: S 900 / M 1000 / L 1200 (USD).
    const { rows: [tee] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'tee', 'CX63 Tee', 'active') RETURNING id",
      [store.id, brand.id],
    );
    teeId = tee.id;
    const { rows: [opt] } = await c.query("INSERT INTO product_options (product_id, name) VALUES ($1, 'Size') RETURNING id", [tee.id]);
    const sizes = {};
    for (const size of ["S", "M", "L"]) {
      const { rows: [v] } = await c.query("INSERT INTO product_option_values (option_id, value) VALUES ($1, $2) RETURNING id", [opt.id, size]);
      sizes[size] = v.id;
    }
    for (const [size, price] of [["S", 900], ["M", 1000], ["L", 1200]]) {
      const { rows: [v] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
        [tee.id, `TEE-${size}`, price],
      );
      await c.query("INSERT INTO variant_option_values (variant_id, option_value_id) VALUES ($1, $2)", [v.id, sizes[size]]);
      if (size === "S") teeS = v.id;
      if (size === "M") teeM = v.id;
      if (size === "L") teeL = v.id;
    }
    // One red product image for the tee (visual-search candidate).
    await c.query(
      "INSERT INTO product_media (org_id, product_id, source_url, alt_text, media_type, is_primary, position) VALUES ($1, $2, 'https://example.test/tee-red.png', 'Red tee', 'image', true, 0)",
      [orgId, tee.id],
    );
    const { rows: [widget] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'widget', 'Widget One', 'active') RETURNING id",
      [store.id, brand.id],
    );
    widgetId = widget.id;
    const { rows: [wv] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, $3, 'USD', 'active') RETURNING id",
      [widget.id, "WIDGET-1", 1999],
    );
    widgetVariant = wv.id;
    await c.query(
      "INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 500, 'USD')",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'Sales tax', 0, false)",
      [orgId, store.id],
    );
    // Owner + a plain member (no permission grants) for RBAC tests.
    const { rows: [owner] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
    ownerMemberId = owner.id;
    ownerToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, owner.id, sha256Hex(ownerToken)]);
    const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id", [orgId, randomUUID()]);
    memberMemberId = member.id;
    memberToken = randomBytes(32).toString("hex");
    await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(memberToken)]);
    // Signed-in customer (Asha) + a second customer for ownership tests.
    const { rows: [customer] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, DETAILS.email, DETAILS.name]);
    customerId = customer.id;
    customerToken = (await createCustomerSession(c, orgId, store.id, customer.id)).token;
    const { rows: [other] } = await c.query("INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id", [orgId, "other@example.test", "Other Customer"]);
    otherCustomerId = other.id;
    otherCustomerToken = (await createCustomerSession(c, orgId, store.id, other.id)).token;
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

// ---- HTTP helpers (jar tracks every cookie, not just cart_token) ----

const jar = {};
function jarCookieString() {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}
function absorbSetCookie(res) {
  const sc = res.headers["set-cookie"];
  if (!sc) return;
  for (const cookie of Array.isArray(sc) ? sc : [sc]) {
    const m = /^([^=]+)=([^;]+)/.exec(cookie);
    if (m) jar[m[1]] = m[2];
  }
}
function request({ host = HOST, method = "GET", path, body, multipart, cookies = null }) {
  const headers = { host };
  const cookieString = cookies ?? jarCookieString();
  if (cookieString) headers.cookie = cookieString;
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  } else if (multipart) {
    payload = multipart.body;
    headers["content-type"] = `multipart/form-data; boundary=${multipart.boundary}`;
    headers["content-length"] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        absorbSetCookie(res);
        resolve({ status: res.statusCode, location: res.headers.location, text: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}
function asAdminPath(path, method = "GET", body = null, { asMember = false } = {}) {
  const token = asMember ? memberToken : ownerToken;
  const params = body ? new URLSearchParams(body) : null;
  if (method === "POST" && params) params.set("csrf_token", createCsrfToken(token, process.env.CSRF_SECRET));
  return request({
    method,
    path,
    body: params ? Object.fromEntries(params) : null,
    cookies: `owner_token=${token}`,
  });
}
function asCustomerPath(path, method = "GET", body = null, token = customerToken) {
  return request({ method, path, body, cookies: `customer_token=${token}` });
}
async function startCheckout(variantId, quantity = 1) {
  delete jar.cart_token; // every checkout starts from a fresh cart
  await request({ method: "POST", path: "/cart/add", body: { variant_id: variantId, quantity: String(quantity) } });
  const initiated = await request({ method: "POST", path: "/cart/checkout", body: {} });
  assert.equal(initiated.status, 303);
  return initiated.location; // /checkout/:id
}
async function placeAndPay(variantId, details = DETAILS) {
  delete jar.cart_token; // never reuse a recovered/abandoned cart
  const checkoutPath = await startCheckout(variantId);
  const placed = await request({ method: "POST", path: `${checkoutPath}/place`, body: details });
  assert.equal(placed.status, 303, `place failed: ${placed.text.slice(0, 400)}`);
  const orderId = placed.location.split("/").pop();
  const paid = await request({ method: "POST", path: `/orders/${orderId}/pay`, body: { outcome: "pay" } });
  assert.equal(paid.status, 303, `pay failed: ${paid.text.slice(0, 400)}`);
  return orderId;
}

// ---- minimal PNG writer (test-side only) ----

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), data])), 8 + data.length);
  return out;
}
function makePng(width, height, pixelFn, colorType = 2) {
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 1;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * channels + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const px = pixelFn(x, y);
      for (let c = 0; c < channels; c++) raw[rowStart + 1 + x * channels + c] = px[c];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const redPng = () => makePng(16, 16, () => [255, 0, 0]);
function multipartPng(buffer, filename = "photo.png") {
  const boundary = "----cx63testboundary";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { boundary, body: Buffer.concat([head, buffer, tail]) };
}

// ---- Admin: loyalty ----

test("cx63 admin: loyalty program create + activate + pause, gift-card expire, referral create", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/cx/loyalty");
  assert.equal(page.status, 200);
  assert.match(page.text, /Loyalty/);
  const created = await asAdminPath("/admin/cx/loyalty", "POST", {
    store_id: storeId, points_per_1000_minor: "10", points_value_minor: "100",
    tier1_name: "Bronze", tier1_min: "0", tier2_name: "Silver", tier2_min: "1000",
    tier3_name: "Gold", tier3_min: "5000", expiry_days: "365",
  });
  assert.equal(created.status, 303);
  const afterCreate = await asAdminPath("/admin/cx/loyalty");
  assert.match(afterCreate.text, /Bronze/);
  assert.match(afterCreate.text, /draft/);
  const activated = await asAdminPath(`/admin/cx/loyalty/${storeId}/activate`, "POST", {});
  assert.equal(activated.status, 303);
  const afterActivate = await asAdminPath("/admin/cx/loyalty");
  assert.match(afterActivate.text, /active/);
  const paused = await asAdminPath(`/admin/cx/loyalty/${storeId}/pause`, "POST", {});
  assert.equal(paused.status, 303);
  // Gift-card expire/void + referral create need real rows.
  let giftCardId;
  let referralCode;
  await asOrg(ctx.app, orgId, async (c) => {
    const bought = await purchaseGiftCard(c, orgId, storeId, { amountMinor: 2000, currency: "USD" });
    giftCardId = bought.giftCard.id;
    const referral = await createReferralCode(c, orgId, storeId, customerId, { referrerRewardPoints: 100, refereeRewardPoints: 50 });
    referralCode = referral.code;
  });
  const expired = await asAdminPath(`/admin/cx/loyalty/gift-cards/${giftCardId}/expire`, "POST", {});
  assert.equal(expired.status, 303);
  const afterExpire = await asAdminPath("/admin/cx/loyalty");
  assert.match(afterExpire.text, /expired/);
  const referred = await asAdminPath("/admin/cx/loyalty/referrals", "POST", { store_id: storeId, customer_id: otherCustomerId });
  assert.equal(referred.status, 303);
  const afterReferral = await asAdminPath("/admin/cx/loyalty");
  assert.match(afterReferral.text, new RegExp(referralCode));
});

// ---- Admin: RBAC ----

test("cx63 admin: a member without the permission gets 403 on every 0063 POST route", { skip: !hasDb && skipReason }, async () => {
  const attempts = [
    ["/admin/cx/loyalty", { store_id: storeId }],
    [`/admin/cx/loyalty/${storeId}/activate`, {}],
    ["/admin/cx/retention/toggle", { store_id: storeId, enabled: "0" }],
    ["/admin/cx/creators", { store_id: storeId, display_name: "Nope" }],
    ["/admin/cx/protocols/ap2/disable", {}],
  ];
  for (const [path, body] of attempts) {
    const res = await asAdminPath(path, "POST", body, { asMember: true });
    assert.equal(res.status, 403, `${path} should be 403 for an unprivileged member`);
  }
  // The plain member also cannot see the pages.
  const page = await asAdminPath("/admin/cx/loyalty", "GET", null, { asMember: true });
  assert.equal(page.status, 403);
});

// Regression: the roles revoke route regex used to match only one-dot
// permissions ([a-z]+\.[a-z]+), so revoking cx.loyalty.manage (and the
// wave-0062 cx.* permissions) 404d. It now matches multi-dot names.
test("cx63 rbac: revoking a two-dot permission (cx.loyalty.manage) works via the roles route", { skip: !hasDb && skipReason }, async () => {
  let roleId;
  await asOrg(ctx.app, orgId, async (c) => {
    const role = await createRole(c, orgId, { name: "cx-revoke-tester" });
    roleId = role.id;
    await grantPermission(c, orgId, roleId, "cx.loyalty.manage");
    await assignRole(c, orgId, memberMemberId, roleId);
    assert.equal(await hasPermission(c, orgId, memberMemberId, "cx.loyalty.manage"), true);
  });
  const revoked = await asAdminPath(`/admin/roles/${roleId}/permissions/cx.loyalty.manage/revoke`, "POST", {});
  assert.equal(revoked.status, 303, `revoke failed: ${revoked.text.slice(0, 300)}`);
  await asOrg(ctx.app, orgId, async (c) => {
    assert.equal(await hasPermission(c, orgId, memberMemberId, "cx.loyalty.manage"), false, "permission must be gone after revoke");
  });
});

// ---- Admin: retention + visual search + protocols ----

test("cx63 admin: retention page + toggle, visual-search page, protocols disable/enable", { skip: !hasDb && skipReason }, async () => {
  const retention = await asAdminPath("/admin/cx/retention");
  assert.equal(retention.status, 200);
  assert.match(retention.text, /Retention/);
  assert.match(retention.text, /abandoned_cart_mark/);
  const toggled = await asAdminPath("/admin/cx/retention/toggle", "POST", { store_id: storeId, enabled: "0" });
  assert.equal(toggled.status, 303);
  const afterToggle = await asAdminPath("/admin/cx/retention");
  assert.match(afterToggle.text, /disabled/);
  await asAdminPath("/admin/cx/retention/toggle", "POST", { store_id: storeId, enabled: "1" });
  const visual = await asAdminPath("/admin/cx/visual-search");
  assert.equal(visual.status, 200);
  assert.match(visual.text, /similarity estimate/);
  const protocols = await asAdminPath(`/admin/cx/protocols?store=${storeId}`);
  assert.equal(protocols.status, 200);
  assert.match(protocols.text, /yes — enabled/);
  assert.match(protocols.text, /enabled by default/);
  const disabled = await asAdminPath("/admin/cx/protocols/ap2/disable", "POST", { store_id: storeId });
  assert.equal(disabled.status, 303);
  const afterDisable = await asAdminPath(`/admin/cx/protocols?store=${storeId}`);
  assert.match(afterDisable.text, /no — disabled/);
  const enabled = await asAdminPath("/admin/cx/protocols/ap2/enable", "POST", { store_id: storeId });
  assert.equal(enabled.status, 303);
});

// ---- Admin: sizing report + product rates ----

test("cx63 admin: sizing report + per-size rates show 'no orders yet' before any order", { skip: !hasDb && skipReason }, async () => {
  const report = await asAdminPath("/admin/cx/sizing");
  assert.equal(report.status, 200);
  assert.match(report.text, /Sizing/);
  const product = await asAdminPath(`/admin/cx/sizing/product/${teeId}`);
  assert.equal(product.status, 200);
  assert.match(product.text, /CX63 Tee/);
  assert.match(product.text, /no orders yet/);
  await asOrg(ctx.app, orgId, async (c) => {
    const { sizes: rates } = await getSizeReturnRates(c, orgId, storeId, { productId: teeId });
    for (const rate of rates) assert.equal(rate.rateBps, null);
  });
});

// ---- Admin: creators + payout ----

test("cx63 admin: creator create, UGC rights gate, payout generate/issue/mark-paid", { skip: !hasDb && skipReason }, async () => {
  // Payouts need a real affiliate link: seed + approve one first.
  await asOrg(ctx.app, orgId, async (c) => {
    const affiliate = await createAffiliate(c, orgId, { storeId, name: "Meera Makes", email: "meera@example.test", code: "meera-1", commissionBps: 1000 });
    await approveAffiliate(c, orgId, affiliate.id);
  });
  const created = await asAdminPath("/admin/cx/creators", "POST", {
    store_id: storeId, display_name: "Meera Makes", email: "meera@example.test", affiliate_ref: "meera-1",
  });
  assert.equal(created.status, 303);
  const page = await asAdminPath("/admin/cx/creators");
  assert.match(page.text, /Meera Makes/);
  let creatorId;
  let contentId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [creator] } = await c.query("SELECT id FROM creators WHERE display_name = $1", ["Meera Makes"]);
    creatorId = creator.id;
    const content = await submitCreatorContent(c, orgId, storeId, {
      creatorId, productId: teeId, kind: "photo", body: "Love this tee", mediaUrl: "https://example.test/ugc.mp4",
    });
    contentId = content.id;
  });
  // Rights pending: approval must fail with the engine error, honestly.
  const blocked = await asAdminPath(`/admin/cx/creator-content/${contentId}/approve`, "POST", { rights_status: "pending" });
  assert.equal(blocked.status, 200);
  assert.match(blocked.text, /rights.*not cleared|not cleared/i);
  const approved = await asAdminPath(`/admin/cx/creator-content/${contentId}/approve`, "POST", { rights_status: "cleared" });
  assert.equal(approved.status, 303);
  const statementId = await asOrg(ctx.app, orgId, async (c) => {
    const statement = await generatePayoutStatement(c, orgId, creatorId, { periodStart: "2026-10-01", periodEnd: "2026-10-31" });
    return statement.id;
  });
  const issued = await asAdminPath(`/admin/cx/payouts/${statementId}/issue`, "POST", {});
  assert.equal(issued.status, 303);
  const paid = await asAdminPath(`/admin/cx/payouts/${statementId}/mark-paid`, "POST", {});
  assert.equal(paid.status, 303);
  const afterPaid = await asAdminPath("/admin/cx/creators");
  assert.match(afterPaid.text, /out-of-band payment/);
});

// ---- Storefront: gift cards ----

test("cx63 storefront: gift-card purchase (test PSP) shows the code once; lookup finds the balance", { skip: !hasDb && skipReason }, async () => {
  const page = await request({ path: "/gift-cards" });
  assert.equal(page.status, 200);
  assert.match(page.text, /Buy a gift card/);
  const bought = await request({
    method: "POST",
    path: "/gift-cards/purchase",
    body: { amount: "25.00", currency: "USD", email: "buyer@example.test" },
  });
  assert.equal(bought.status, 200);
  const codeMatch = /<strong>Gift card code: (GC-[0-9a-f]{24})<\/strong>/.exec(bought.text);
  assert.ok(codeMatch, `purchase page should show the code once: ${bought.text.slice(0, 500)}`);
  const code = codeMatch[1];
  assert.match(bought.text, /shown <strong>once<\/strong>/);
  // The purchase page afterwards never shows the code again.
  const again = await request({ path: "/gift-cards" });
  assert.doesNotMatch(again.text, new RegExp(code));
  // Balance lookup by code works and shows transactions, never the code.
  const lookup = await request({ method: "POST", path: "/gift-cards/lookup", body: { code } });
  assert.equal(lookup.status, 200);
  assert.match(lookup.text, /\$25\.00/);
  assert.match(lookup.text, /active/);
  // Unknown code is a plain not-found message.
  const missing = await request({ method: "POST", path: "/gift-cards/lookup", body: { code: "GC-DOES-NOT-EXIST" } });
  assert.equal(missing.status, 200);
  assert.match(missing.text, /No gift card matches this code/);
  // Money check: exactly one captured payment intent, amount = card amount.
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [gc] } = await c.query("SELECT id FROM gift_cards WHERE code_hash = $1", [createHash("sha256").update(code).digest("hex")]);
    assert.ok(gc, "gift card row should exist");
    const { rows: [order] } = await c.query("SELECT id, status, total_minor FROM merchant_orders WHERE id = (SELECT purchased_order_id FROM gift_cards WHERE id = $1)", [gc.id]);
    assert.equal(order.status, "paid");
    assert.equal(order.total_minor, 2500);
    const { rows: intents } = await c.query("SELECT status, amount_minor FROM payment_intents WHERE order_id = $1", [order.id]);
    assert.equal(intents.length, 1);
    assert.equal(intents[0].status, "captured");
    assert.equal(intents[0].amount_minor, 2500);
  });
});

// ---- Storefront: visual search ----

test("cx63 storefront: visual search ranks the red tee (stubbed fetch) and labels scores as estimates", { skip: !hasDb && skipReason }, async () => {
  const page = await request({ path: "/visual-search" });
  assert.equal(page.status, 200);
  assert.match(page.text, /similarity estimates? \(colour histogram \+ perceptual hash, no ML model\)/);
  // Direct page helper with a stubbed fetcher: the red tee matches.
  const result = await asOrg(ctx.app, orgId, async (c) => runVisualSearchForPage(c, orgId, storeId, redPng(), {
    fetchImage: async () => redPng(),
  }));
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].product_id, teeId);
  assert.match(result.results[0].product.name, /CX63 Tee/);
  // HTTP upload: the real candidate fetch fails (example.test), so the
  // query is recorded and the page reports no matches honestly.
  // The direct stubbed search above cached the tee's signature
  // in-process, so the HTTP upload now finds the tee as a match.
  const uploaded = await request({ method: "POST", path: "/visual-search", multipart: multipartPng(redPng()) });
  assert.equal(uploaded.status, 200);
  assert.match(uploaded.text, /CX63 Tee/);
  assert.match(uploaded.text, /similarity estimate/);
  // JPEG bytes are rejected with the friendly message.
  const jpeg = await request({
    method: "POST",
    path: "/visual-search",
    multipart: multipartPng(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), "photo.jpg"),
  });
  assert.equal(jpeg.status, 200);
  assert.match(jpeg.text, /Upload a PNG image/);
});

// ---- Storefront: cart recovery ----

test("cx63 storefront: /cart/recover restores only the owner's abandoned cart", { skip: !hasDb && skipReason }, async () => {
  const cartId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [cart] } = await c.query(
      "INSERT INTO carts (id, store_id, customer_id, session_token_hash, currency, status, expires_at) VALUES ($1, $2, $3, $4, 'USD', 'abandoned', now() + interval '1 day') RETURNING id",
      [randomUUID(), storeId, customerId, createHash("sha256").update("recover-cart-token").digest("hex")],
    );
    await c.query("INSERT INTO cart_items (cart_id, variant_id, quantity, unit_price_minor, currency) VALUES ($1, $2, 1, 1999, 'USD')", [cart.id, widgetVariant]);
    return cart.id;
  });
  // Another customer: 404, nothing exposed.
  const other = await asCustomerPath(`/cart/recover?cart_id=${cartId}`, "GET", null, otherCustomerToken);
  assert.equal(other.status, 404);
  // Owner: redirect to /cart with a fresh cart_token cookie.
  const recovered = await asCustomerPath(`/cart/recover?cart_id=${cartId}`);
  assert.equal(recovered.status, 303);
  assert.equal(recovered.location, "/cart");
  assert.ok(jar.cart_token, "a fresh cart token should be set");
  const { status } = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status FROM carts WHERE id = $1", [cartId]);
    return row;
  });
  assert.equal(status, "active");
  // Direct helper: anonymous id-only lookup returns null.
  const anonymous = await asOrg(ctx.app, orgId, async (c) => resolveAbandonedCart(c, storeId, cartId, null));
  assert.equal(anonymous, null);
});

// ---- Storefront: account loyalty + PDP ----

test("cx63 storefront: account shows loyalty balance, credit and referrals; PDP shows fit basis + creator content", { skip: !hasDb && skipReason }, async () => {
  // Earn points for a real paid order, grant credit, make a referral code.
  const orderId = await placeAndPay(teeM);
  await asOrg(ctx.app, orgId, async (c) => {
    // The loyalty program was left paused by the admin test —
    // earning points needs it active.
    await activateLoyaltyProgram(c, orgId, storeId);
    await earnPointsForOrder(c, orgId, storeId, orderId);
    await grantStoreCredit(c, orgId, storeId, customerId, 750, "manual", "cx63-test-goodwill", { reason: "goodwill" });
    await createReferralCode(c, orgId, storeId, customerId, { referrerRewardPoints: 100, refereeRewardPoints: 50 });
    // A kept-size profile so the PDP recommends M with its basis.
    await c.query(
      "INSERT INTO size_fit_profiles (org_id, store_id, customer_id, brand_id, kept_size, kept_count) VALUES ($1, $2, $3, $4, 'M', 2) ON CONFLICT DO NOTHING",
      [orgId, storeId, customerId, brandId],
    );
    const account = await getLoyaltyAccount(c, orgId, storeId, customerId);
    assert.ok(account.pointsBalance > 0, "points should be earned for the paid order");
    assert.equal(await getStoreCreditBalance(c, orgId, storeId, customerId), 750);
  });
  const account = await asCustomerPath("/account");
  assert.equal(account.status, 200);
  assert.match(account.text, /Loyalty &amp; rewards|Loyalty & rewards/);
  assert.match(account.text, /Your points:/);
  assert.match(account.text, /Store credit/);
  assert.match(account.text, /750 minor units/);
  assert.match(account.text, /Referrals/);
  const pdp = await asCustomerPath("/products/tee");
  assert.equal(pdp.status, 200);
  assert.match(pdp.text, /Recommended size: M/);
  assert.match(pdp.text, /based on your kept size M/);
  assert.match(pdp.text, /Creator content — by Meera Makes/);
  assert.doesNotMatch(pdp.text, /Verified review/);
});

// ---- Gap #1: zero-due orders ----

test("cx63 gap1: a fully-covered order is paid with NO PSP session", { skip: !hasDb && skipReason }, async () => {
  // Seed coverage: a gift card that covers the whole order
  // (tee M 1000 + freight 500 = 1500). No loyalty program needed —
  // the card alone covers the total.
  let giftCode;
  await asOrg(ctx.app, orgId, async (c) => {
    const bought = await purchaseGiftCard(c, orgId, storeId, { amountMinor: 1500, currency: "USD", buyerCustomerId: customerId });
    giftCode = bought.code;
  });
  const checkoutPath = await startCheckout(teeM);
  const placed = await request({
    method: "POST",
    path: `${checkoutPath}/place`,
    body: { ...DETAILS, gift_card_code: giftCode },
  });
  assert.equal(placed.status, 303, `place failed: ${placed.text.slice(0, 400)}`);
  const orderId = placed.location.split("/").pop();
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status, total_minor, discount_minor FROM merchant_orders WHERE id = $1", [orderId]);
    assert.equal(order.status, "paid");
    assert.equal(order.total_minor, 0, "full coverage leaves nothing due");
    assert.equal(order.discount_minor, 1500);
    const { rows: intents } = await c.query("SELECT id FROM payment_intents WHERE order_id = $1", [orderId]);
    assert.equal(intents.length, 0, "a zero-due order must not create a PSP session");
    const { rows: [outbox] } = await c.query("SELECT event_type FROM outbox_messages WHERE idempotency_key = $1", [`order_paid:${orderId}`]);
    assert.equal(outbox.event_type, "order.paid");
    const { rows: [audit] } = await c.query("SELECT action FROM audit_events WHERE entity_id = $1 AND action = 'order_paid'", [orderId]);
    assert.ok(audit, "order_paid audit row should exist");
    const { rows: [gc] } = await c.query("SELECT status, balance_minor FROM gift_cards WHERE code_hash = $1", [createHash("sha256").update(giftCode).digest("hex")]);
    assert.equal(gc.status, "redeemed", "a fully-spent card walks to redeemed");
    assert.equal(Number(gc.balance_minor), 0);
  });
  // Direct guard: confirmZeroDueOrderPaid refuses a placed non-zero
  // order and reports an already-paid order without touching it.
  // (A paid order returns { alreadyPaid: true } before the total
  // check, so the rejection case needs a still-placed order.)
  const placedPath = await startCheckout(widgetVariant);
  const placedOnly = await request({ method: "POST", path: `${placedPath}/place`, body: DETAILS });
  assert.equal(placedOnly.status, 303);
  const placedOrderId = placedOnly.location.split("/").pop();
  await asOrg(ctx.app, orgId, async (c) => {
    await assert.rejects(
      () => confirmZeroDueOrderPaid(c, orgId, { orderId: placedOrderId }),
      (err) => err.code === "zero_due_amount_not_zero",
    );
    const again = await confirmZeroDueOrderPaid(c, orgId, { orderId });
    assert.equal(again.alreadyPaid, true);
  });
});

// ---- Gap #2: pricier size exchange (refund + recharge) ----

test("cx63 gap2: pricier exchange refunds the original line in full; replacement pays in full; net = difference", { skip: !hasDb && skipReason }, async () => {
  // Paid order: tee M (1000) + freight 500 = 1500.
  const orderId = await placeAndPay(teeM);
  let returnRequestId;
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [order] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    assert.equal(order.status, "paid");
    const { rows: [line] } = await c.query("SELECT id FROM merchant_order_lines WHERE order_id = $1 AND variant_id = $2", [orderId, teeM]);
    const ret = await createReturnRequest(c, orgId, orderId, "wrong size", {
      reasonKey: "size_fit",
      lines: [{ merchantOrderLineId: line.id, quantity: 1 }],
    });
    returnRequestId = ret.id;
    await transitionReturn(c, orgId, returnRequestId, "approved", { memberId: ownerMemberId });
  });
  // Customer requests the exchange to the pricier L (1200) from the
  // account order page.
  const requested = await asCustomerPath(`/account/orders/${orderId}/size-exchanges`, "POST", {
    return_request_id: returnRequestId,
    product_id: teeId,
    from_variant_id: teeM,
    to_variant_id: teeL,
  });
  assert.equal(requested.status, 303, `exchange request failed: ${requested.text.slice(0, 400)}`);
  const exchangeId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [ex] } = await c.query("SELECT id, status, price_difference_minor FROM size_exchanges WHERE original_order_id = $1", [orderId]);
    assert.equal(ex.status, "requested");
    assert.equal(Number(ex.price_difference_minor), 200);
    return ex.id;
  });
  // Admin approves, then fulfils — the fulfil route refunds the
  // original line in full and leaves the replacement payable in full.
  const approved = await asAdminPath(`/admin/cx/size-exchanges/${exchangeId}/approve`, "POST", { to_variant_id: teeL });
  assert.equal(approved.status, 303);
  const fulfilled = await asAdminPath(`/admin/cx/size-exchanges/${exchangeId}/fulfil`, "POST", {});
  // The fulfil route re-renders the queue (200) with a notice
  // spelling out the refund + the replacement's full price, so the
  // admin sees the money outcome instead of a bare redirect.
  assert.equal(fulfilled.status, 200, `fulfil failed: ${fulfilled.text.slice(0, 400)}`);
  assert.match(fulfilled.text, /Original line refunded 1000 minor units/);
  const { replacementOrderId, refundRow } = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [ex] } = await c.query("SELECT new_order_id, refund_id, status FROM size_exchanges WHERE id = $1", [exchangeId]);
    assert.equal(ex.status, "fulfilled");
    assert.ok(ex.new_order_id, "a replacement order should exist");
    assert.ok(ex.refund_id, "the full-line refund should be recorded");
    const { rows: [refund] } = await c.query("SELECT amount_minor, status FROM refunds WHERE id = $1", [ex.refund_id]);
    assert.equal(refund.amount_minor, 1000, "refund = the full original line price");
    const { rows: [original] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [orderId]);
    assert.equal(original.status, "partially_refunded");
    const { rows: [replacement] } = await c.query("SELECT status, total_minor FROM merchant_orders WHERE id = $1", [ex.new_order_id]);
    assert.equal(replacement.status, "placed");
    assert.equal(replacement.total_minor, 1200, "replacement is payable in full (no freight on a replacement)");
    return { replacementOrderId: ex.new_order_id, refundRow: refund };
  });
  assert.equal(refundRow.status, "succeeded");
  // The customer pays the replacement in full via the normal pay flow.
  const paid = await request({ method: "POST", path: `/orders/${replacementOrderId}/pay`, body: { outcome: "pay" } });
  assert.equal(paid.status, 303, `replacement pay failed: ${paid.text.slice(0, 400)}`);
  await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [replacement] } = await c.query("SELECT status FROM merchant_orders WHERE id = $1", [replacementOrderId]);
    assert.equal(replacement.status, "paid");
    // Net money: customer paid 1500 (original) + 1200 (replacement)
    // and was refunded 1000 → net 1700 = original freight 500 +
    // new line 1200. No double-charge.
    const { rows: [money] } = await c.query(
      `SELECT
         (SELECT COALESCE(SUM(amount_minor), 0) FROM payment_intents WHERE order_id IN ($1, $2) AND status = 'captured') AS captured,
         (SELECT COALESCE(SUM(amount_minor), 0) FROM refunds WHERE order_id = $1) AS refunded`,
      [orderId, replacementOrderId],
    );
    assert.equal(Number(money.captured), 2700);
    assert.equal(Number(money.refunded), 1000);
    assert.equal(Number(money.captured) - Number(money.refunded), 1700);
  });
  // The account order page shows the exchange + its handling.
  const orderPage = await asCustomerPath(`/account/orders/${orderId}`);
  assert.equal(orderPage.status, 200);
  assert.match(orderPage.text, /Size exchange/);
  assert.match(orderPage.text, /fulfilled/);
});
