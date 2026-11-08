// Shared Playwright E2E helpers (Wave 0066). Not a test file.
//
// Boots the API + storefront against the disposable test DB
// (TEST_DATABASE_URL, one setupTestDb per spec file — specs run
// serially, --test-concurrency=1) and seeds one store + product.
//
// Navigation uses real URLs with a "*.localhost" hostname:
// Chromium resolves *.localhost to 127.0.0.1 natively and
// bypasses proxies for it, so the storefront routes by Host
// exactly as in production — no /etc/hosts edit and no
// --host-resolver-rules (the sandbox egress proxy swallows
// mapped .example.test hostnames with ERR_EMPTY_RESPONSE, even
// with --no-proxy-server). The same launch works locally and
// in CI.
import http from "node:http";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createStorefrontServer } from "../../apps/storefront/src/server.mjs";
import { createApiServer } from "../../apps/api/src/server.mjs";
import { createClient } from "../../apps/api/src/sdk.mjs";
import { sha256Hex } from "../../apps/api/src/auth.mjs";
import { setupTestDb, teardownTestDb, asOrg } from "../../packages/commerce-core/src/db-setup.mjs";
import { createCsrfToken } from "../../apps/storefront/src/csrf.mjs";
import { createTestProvider } from "@botsteam-commerce/psp";
import { createPaymentSession } from "../../packages/commerce-core/src/order-capture.mjs";

export const VISUAL_DIFF_THRESHOLD = 0.1; // pixelmatch per-pixel colour threshold
// Fail when >10% of pixels differ from the baseline. The 1% value
// this replaced was PROVEN too tight across environments: the same
// code + same seed renders 4.13% different between the sandbox
// Chromium and CI's headless-shell Chromium (CI run 42483234018,
// job e2e — font rasterization / system fonts, not a product
// change). 10% still fails on gross breakage — a missing section,
// a blank page, a broken grid — while tolerating font drift. A
// size mismatch still fails outright (ratio 1.0 in checkVisual).
export const VISUAL_MAX_MISMATCH_RATIO = 0.10;

// True when a Playwright Chromium binary is installed. The CI
// check-test job does NOT install browsers (only the e2e job
// does) — specs skip on !hasBrowser instead of hanging: before
// this guard, bootE2E created the API + storefront servers and
// then chromium.launch() threw, leaking the listening servers
// and pools, so the test file's process never exited and
// `npm test` hung forever (wave CI run 42483234018 check-test
// and deploy run 42483234044 gate both stuck >90 min in
// `npm test`; previous CIs took ~8 min). Reproduced locally
// with PLAYWRIGHT_BROWSERS_PATH pointed at an empty dir.
export const hasBrowser = existsSync(chromium.executablePath());
export const BROWSER_SKIP_REASON = "Chromium is not installed — browser specs run in the e2e CI job (which installs it)";

export const DETAILS = {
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

/** Boot API + storefront, seed org/owner/store/product. Returns the context; call close() in test.after. */
export async function bootE2E({ host, slug }) {
  // The browser launches FIRST: if it throws, nothing else
  // exists yet to leak (servers, pools). Everything created
  // after it is torn down in the catch below.
  const browser = await chromium.launch({
    headless: true,
    // --no-proxy-server: the sandbox sets a CONNECT proxy for
    // external hosts; *.localhost bypasses proxies anyway, but
    // the flag keeps the launch hermetic.
    args: ["--no-proxy-server"],
  });
  let ctx;
  let api;
  let storefront;
  try {
    ctx = await setupTestDb();
    api = createApiServer(ctx.app);
    const apiAddress = await api.listen(0);
    const apiPort = apiAddress.port;
    const apiClient = createClient(`http://127.0.0.1:${apiPort}`);
    storefront = createStorefrontServer(ctx.app);
    const sfPort = await storefront.listen(0);
    const orgId = randomUUID();
    let ownerToken;
    let storeId;
    let variantId;
    let productId;
    await asOrg(ctx.app, orgId, async (c) => {
      await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, `${slug}-org`, `${slug} Org`]);
      const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [orgId, `${slug}-brand`, `${slug} Brand`]);
      const { rows: [store] } = await c.query(
        "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
        [orgId, brand.id, `${slug}-store`, `${slug} Store`],
      );
      storeId = store.id;
      await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [store.id, host]);
      const { rows: [member] } = await c.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id", [orgId, randomUUID()]);
      ownerToken = randomBytes(32).toString("hex");
      await c.query("INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')", [orgId, member.id, sha256Hex(ownerToken)]);
      const { rows: [product] } = await c.query(
        "INSERT INTO products (store_id, brand_id, slug, name, description, status) VALUES ($1, $2, $3, $4, $5, 'active') RETURNING id",
        [store.id, brand.id, `${slug}-widget`, `${slug} Widget`, `${slug} widget, honestly made.`],
      );
      productId = product.id;
      await c.query(
        "INSERT INTO product_media (org_id, product_id, source_url, alt_text, media_type, is_primary, position) VALUES ($1, $2, $3, $4, 'image', true, 0)",
        [orgId, product.id, "https://example.test/widget.jpg", `${slug} Widget — blue ceramic mug`],
      );
      const { rows: [variant] } = await c.query(
        "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, $2, 1999, 'USD', 'active') RETURNING id",
        [product.id, `${slug}-SKU`],
      );
      variantId = variant.id;
      await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
      await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
      await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'IN', 499, 'USD')", [orgId, store.id]);
      await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'IN', 'IN Tax', 1000, false)", [orgId, store.id]);
    });
    const baseUrl = `http://${host}:${sfPort}`;
    return {
      ctx, api, apiPort, apiClient, storefront, sfPort, browser, baseUrl, orgId, ownerToken, storeId, variantId, productId, host,
      async close() {
        await browser.close().catch(() => {});
        await storefront.close().catch(() => {});
        await api.close().catch(() => {});
        await teardownTestDb(ctx).catch(() => {});
      },
    };
  } catch (err) {
    // A failure after the browser launched must not leak the
    // browser, the servers, or the test DB (see the hang note
    // on hasBrowser above).
    await browser.close().catch(() => {});
    if (storefront) await storefront.close().catch(() => {});
    if (api) await api.close().catch(() => {});
    if (ctx) await teardownTestDb(ctx).catch(() => {});
    throw err;
  }
}

/** Raw HTTP request against the storefront with a Host header + cookie jar (for seeding flows the browser does not drive). */
export function httpRequest(port, host, jar, { method = "GET", path, body, extraCookie } = {}) {
  const cookies = { ...jar };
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

/** CSRF token for an admin POST made as the owner (server.mjs checks it in handleAdmin). */
export function adminCsrf(ownerToken) {
  return createCsrfToken(ownerToken, process.env.CSRF_SECRET);
}

/** Pay an order through the test PSP: create the session, then drive authorized + captured webhooks. Returns the intent status. */
export async function payOrderViaTestPsp(e2e, orderId, { amountMinor, webhookSecret }) {
  const provider = createTestProvider({ webhookSecret });
  let session;
  await asOrg(e2e.ctx.app, e2e.orgId, async (c) => {
    session = await createPaymentSession(c, e2e.orgId, provider, { orderId, buyer: { email: DETAILS.email, name: DETAILS.name } });
    await c.query("UPDATE payment_intents SET status = 'processing' WHERE provider_intent_id = $1", [session.providerIntentId]);
  });
  const sign = (raw) => createHmac("sha256", webhookSecret).update(raw).digest("hex");
  async function postWebhook(type) {
    const body = { event_id: `test_evt_${randomUUID()}`, type, provider_intent_id: session.providerIntentId, amount_minor: amountMinor, currency: "USD" };
    const raw = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port: e2e.apiPort, path: "/webhooks/psp/test", method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(raw),
          "x-test-signature": sign(raw),
          "x-test-timestamp": String(Math.floor(Date.now() / 1000)),
          "x-test-event-id": body.event_id,
        },
      }, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      });
      req.on("error", reject);
      req.end(raw);
    });
  }
  const authorized = await postWebhook("authorized");
  const captured = await postWebhook("captured");
  return { authorized, captured, session };
}

/**
 * Visual regression: screenshot the page, compare with the
 * committed baseline in tests/e2e/baselines/<name>.png using
 * pixelmatch (threshold VISUAL_DIFF_THRESHOLD). A missing
 * baseline is CREATED (first run) and the check passes with the
 * fact recorded in the returned object — a baseline is never
 * silently treated as a pass. Fails the caller when the mismatch
 * ratio exceeds VISUAL_MAX_MISMATCH_RATIO.
 */
export async function checkVisual(page, name) {
  const dir = new URL("./baselines/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  const baselinePath = new URL(`./baselines/${name}.png`, import.meta.url);
  const shot = await page.screenshot({ fullPage: false });
  if (!existsSync(baselinePath)) {
    writeFileSync(baselinePath, shot);
    return { name, baselineCreated: true, mismatchRatio: 0, diffPixels: 0 };
  }
  const expected = PNG.sync.read(readFileSync(baselinePath));
  const actual = PNG.sync.read(shot);
  if (expected.width !== actual.width || expected.height !== actual.height) {
    return { name, baselineCreated: false, mismatchRatio: 1, diffPixels: -1, sizeMismatch: `${expected.width}x${expected.height} vs ${actual.width}x${actual.height}` };
  }
  const diff = new PNG({ width: expected.width, height: expected.height });
  const diffPixels = pixelmatch(expected.data, actual.data, diff.data, expected.width, expected.height, { threshold: VISUAL_DIFF_THRESHOLD });
  const mismatchRatio = diffPixels / (expected.width * expected.height);
  return { name, baselineCreated: false, mismatchRatio, diffPixels };
}
