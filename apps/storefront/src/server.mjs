// @botsteam-commerce/storefront — the storefront server.
//
// Routing: resolve the store from the Host header (P2-01), then
// dispatch by path inside that store's org context:
//   GET /                  home (the published 'home' page, or a default)
//   GET /p/:slug           a published page
//   GET /products/:slug    a product detail page (active products only)
//   GET /search?q=...      name/slug search
//   GET /collections        published collections overview
//   GET /collections/:slug  a published collection's products
//   GET /categories/:slug   a published category's products
//   GET /new-arrivals | /best-sellers | /trending | /deals | /sale
//                           merchandised listings (real order data;
//                           deals/sale list really discounted products
//                           — P4; empty only when no promotion runs)
// Everything is HTML. A host no store serves gets a 404 page, never
// a default store.
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { withTransaction } from "@botsteam-commerce/db";
import { coerceTraceId } from "@botsteam-commerce/commerce-core";
import { resolveStore } from "./resolve.mjs";
import { getActiveTheme, resolveTokens } from "./theme.mjs";
import { getLegalPages, validateContactForm, submitContact } from "./legal.mjs";
import { getCanonicalHost, buildCanonical, buildRobotsTxt, buildSitemap } from "./seo.mjs";
import { renderStorePage } from "@botsteam-commerce/commerce-core";
import { withStoreTx, withOrgTx, getPublishedPage, getActiveProducts, getProductBySlug, getNavPages, listProducts, getFacets } from "./catalog.mjs";
import { getPublishedCollection, listPublishedCollections, listBestSellers } from "./collections.mjs";
import { listPublishedPosts, getPublishedPostBySlug } from "./posts.mjs";
import { listApprovedReviews, getReviewSummary, findPurchasedOrder, submitReview } from "./reviews.mjs";
import { getOrCreateInvoice, getInvoiceDetail, renderInvoiceHtml } from "./invoices.mjs";
import { getSizeChartForProduct, renderSizeChartSection } from "./size-charts.mjs";
import { getPublishedAPlus, renderAPlusSection } from "./a-plus.mjs";
import { resolveLocale, getPublishedProductTexts, getPublishedTranslation, applyProductTranslations, renderLanguageSwitcher } from "./translations.mjs";
import { getPublishedVoiceAssets, renderVoiceSection, transcribeSearchQuery } from "./voice.mjs";
import { addToWishlist, removeFromWishlist, listWishlist, countWishlist, mergeGuestWishlist, listActiveAnnouncements, suggestSearch, wishlistOwnerHash } from "./wishlist.mjs";
import { getGuestCart, createGuestCart, addToCart, getCartDetail, updateLineQuantity, removeLine, createCheckoutForCart, hashCartToken, applyCouponToCart, removeCouponFromCart } from "./cart.mjs";
import { lookupOrderByNumberAndEmail, lookupShipmentByTrackingAndOrderRef, getOrderByIdForTracking, listShippingRules } from "./tracking.mjs";
import { resolveAdminOrg, handleAdmin } from "./admin.mjs";
import { createCsrfToken } from "./csrf.mjs";
import { evaluatePromotions, getProductDiscount, listDiscountedProducts } from "../../../packages/commerce-core/src/promotions.mjs";
import { getRecommendations, getRecommendation, getBundle, recordRecommendationEvent } from "../../../packages/commerce-core/src/d2c.mjs";
import { assertTenantActive } from "../../../packages/commerce-core/src/saas-billing.mjs";
import { recordEventSafe } from "@botsteam-commerce/commerce-core";
import { computePromise, getOrSeedTransitEstimates, estimateDuty, getOrSeedDutyRates } from "@botsteam-commerce/commerce-core";
import { getCdnConfig, cdnCacheSeconds } from "../../../packages/commerce-core/src/reliability-cdn.mjs";
import { consumeRateLimit, isBlocked, isAllowlistedBot } from "../../../packages/commerce-core/src/reliability-rate-limit.mjs";
import { customerReturnsPage } from "./cx-returns-pages.mjs";
import {
  purchaseGiftCardWithTestPayment,
  lookupGiftCardForPage,
  getAccountLoyalty,
  renderAccountLoyaltySection,
  runVisualSearchForPage,
  resolveAbandonedCart,
  listSizeExchangesForOrder,
  requestSizeExchangeForAccount,
  getFitAndCreatorForPdp,
  renderPdpFitSection,
  renderPdpCreatorSection,
  renderAccountExchangesSection,
  parseAmountMinor,
} from "./cx-experience-pages.mjs";
import { getProductVariantSizes } from "@botsteam-commerce/commerce-core";
// Wave 0067 (Builder A): PDP availability + digital disclosure.
import { renderAvailabilityDisclosure } from "../../../packages/commerce-core/src/preorder.mjs";
import { getCompareList, addToCompare, removeFromCompare, listCompareProducts, runQuiz, listPublishedVideos, listApprovedBundlesForProduct } from "../../../packages/commerce-core/src/ux.mjs";
import { buildManifest, solidPng, SERVICE_WORKER_JS } from "./pwa.mjs";
import { recordAffiliateClick, attributeOrderToAffiliate, splitOrderByVendor, recordOrderChannel } from "../../../packages/commerce-core/src/mv.mjs";
// Wave 0067 (Builder B): live commerce shoppable feed.
import { getShoppableFeed } from "../../../packages/commerce-core/src/live-commerce.mjs";
import { getCheckoutDetail, validateCheckoutForm, placeOrder, getOrderConfirmation, getTestProvider, payForOrder, getPaymentState, queueOrderConfirmationNotification } from "./checkout.mjs";
import { handleAgentic } from "./agentic-routes.mjs";
import { handlePublicAuth, handlePartnerRoutes } from "./signup-routes.mjs";
import {
  resolveCustomerSession,
  ensureCustomerSession,
  endCustomerSession,
  getAccountDetail,
  getAccountOrder,
  validateAddressForm,
  addAddress,
  setDefaultAddress,
  requestReturn,
} from "./account.mjs";
import {
  renderHomePage,
  shell,
  escapeHtml,
  buildHreflangTags,
  renderPage,
  renderProductPage,
  renderRecommendationsSection,
  renderSearchPage,
  renderListing,
  renderCollectionsOverview,
  renderBlogList,
  renderBlogPost,
  renderCartPage,
  renderCheckoutPage,
  renderCheckoutExpiredPage,
  renderOrderPage,
  renderAccountPage,
  renderAccountSignInPage,
  renderAccountOrderPage,
  renderWishlistPage,
  renderTrackOrderPage,
  renderOrderStatusPage,
  renderContactPage,
  renderComparePage,
  renderQuizPage,
  renderVideosSection,
  renderBundleSection,
  renderBundlesPage,
  renderGiftCardsPage,
  renderVisualSearchPage,
  renderBrandsPage,
  renderReviewsPage,
  renderPolicyPage,
  renderPaymentPage,
  renderNotFound,
  renderStoreNotFound,
} from "./render.mjs";

/** Parse the listing params (q, price bounds, facets, sort, page) from a URL. */
function parseListingParams(url) {
  const intParam = (name) => {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return null;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) ? n : null;
  };
  const avail = url.searchParams.get("avail");
  return {
    q: (url.searchParams.get("q") ?? "").trim(),
    minPrice: intParam("min_price"),
    maxPrice: intParam("max_price"),
    categories: url.searchParams.getAll("category").filter((s) => s.length > 0),
    ratingMin: intParam("rating"),
    availability: avail === "in" || avail === "out" ? avail : null,
    sort: url.searchParams.get("sort") ?? "newest",
    page: intParam("page") ?? 1,
  };
}

/** Enrich listing products for productCard (Wave 0060): the primary
 * product_media thumbnail, the best real discount, the verified-
 * review summary and the first active variant (quick-add). Batch
 * queries, one per dimension — a missing dimension renders
 * nothing, never an invented value. Mutates + returns the rows. */
async function enrichProducts(client, storeId, products) {
  if (!products || products.length === 0) return products ?? [];
  const ids = [...new Set(products.map((p) => p.id).filter(Boolean))];
  if (ids.length === 0) return products;
  const { rows: mediaRows } = await client.query(
    `SELECT DISTINCT ON (product_id) product_id, source_url, alt_text
       FROM product_media WHERE product_id = ANY($1::uuid[]) AND media_type = 'image'
      ORDER BY product_id, is_primary DESC, position ASC`,
    [ids],
  );
  const mediaById = new Map(mediaRows.map((r) => [r.product_id, r]));
  const { rows: reviewRows } = await client.query(
    `SELECT product_id, COUNT(*)::int AS review_count, AVG(rating)::float AS average_rating
       FROM reviews WHERE product_id = ANY($1::uuid[]) AND status = 'approved' GROUP BY product_id`,
    [ids],
  );
  const reviewsById = new Map(reviewRows.map((r) => [r.product_id, r]));
  const { rows: variantRows } = await client.query(
    `SELECT DISTINCT ON (product_id) product_id, id FROM product_variants
      WHERE product_id = ANY($1::uuid[]) AND status = 'active' ORDER BY product_id, sku ASC`,
    [ids],
  );
  const variantById = new Map(variantRows.map((r) => [r.product_id, r.id]));
  for (const p of products) {
    if (p.min_price !== undefined && p.price_minor === undefined) p.price_minor = Number(p.min_price);
    const media = mediaById.get(p.id);
    if (media) {
      p.thumbnail_url = media.source_url;
      p.thumbnail_alt = media.alt_text;
    }
    const summary = reviewsById.get(p.id);
    if (summary) {
      p.review_count = summary.review_count;
      p.average_rating = summary.average_rating;
      p.has_verified_review = summary.review_count > 0;
    }
    const variantId = variantById.get(p.id);
    if (variantId) p.default_variant_id = variantId;
    const discount = await getProductDiscount(client, { storeId, productId: p.id });
    if (discount && discount.discountMinor > 0 && Number(p.price_minor) > 0) {
      p.discount_minor = discount.discountMinor;
      p.discounted_price_minor = Number(p.price_minor) - discount.discountMinor;
    }
  }
  return products;
}

/** Approved bundles for the whole store, with members — the
 * /bundles page and the homepage bundles section. Draft /
 * rejected bundles never leave this function. */
async function listApprovedBundles(client, storeId) {
  const { rows: bundles } = await client.query(
    "SELECT * FROM d2c_bundles WHERE store_id = $1 AND status = 'approved' ORDER BY created_at ASC",
    [storeId],
  );
  for (const bundle of bundles) {
    const { rows: members } = await client.query(
      `SELECT v.id AS variant_id, v.price_minor, v.currency, p.id AS product_id, p.name AS product_name, p.slug AS product_slug
         FROM product_variants v JOIN products p ON p.id = v.product_id
        WHERE v.id = ANY($1::uuid[]) ORDER BY p.name ASC`,
      [bundle.member_variant_ids],
    );
    bundle.members = members;
  }
  return bundles;
}

/** Approved (verified-purchase) reviews across the store, newest
 * first, with the reviewer's name and the product. */
async function listStoreReviews(client, storeId, { limit = 20 } = {}) {
  const { rows } = await client.query(
    `SELECT r.rating, r.title, r.body, r.created_at, c.name AS customer_name,
            p.slug AS product_slug, p.name AS product_name
       FROM reviews r JOIN customers c ON c.id = r.customer_id
       JOIN products p ON p.id = r.product_id
      WHERE r.store_id = $1 AND r.status = 'approved'
      ORDER BY r.created_at DESC LIMIT $2`,
    [storeId, limit],
  );
  return rows;
}

/** The homepage's real-data sections (Blueprint §5.1) in one
 * place, so the published home page and the default layout read
 * the same sources. Empty sources stay empty — the blocks render
 * honest empty states. */
async function loadHomeSections(client, store) {
  const since30d = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const trending = await listBestSellers(client, store.storeId, { since: since30d, perPage: 8, page: 1 });
  const bestSellers = await listBestSellers(client, store.storeId, { perPage: 8, page: 1 });
  const newArrivals = await listProducts(client, store.storeId, { perPage: 8, sort: "newest" });
  const deals = await listDiscountedProducts(client, { storeId: store.storeId, page: 1, perPage: 8 });
  const bundles = await listApprovedBundles(client, store.storeId);
  const reviews = await listStoreReviews(client, store.storeId, { limit: 6 });
  const { rows: videos } = await client.query(
    `SELECT id, product_id, video_url, title, caption, thumbnail_url
       FROM ux_product_videos WHERE store_id = $1 AND status = 'published' ORDER BY sort_order ASC, created_at ASC LIMIT 6`,
    [store.storeId],
  );
  const guides = await listPublishedPosts(client, store.storeId);
  const categories = await listPublishedCollections(client, store.storeId, "category");
  await enrichProducts(client, store.storeId, trending.items);
  await enrichProducts(client, store.storeId, bestSellers.items);
  await enrichProducts(client, store.storeId, newArrivals.items);
  await enrichProducts(client, store.storeId, deals.items);
  return {
    trending: trending.items,
    bestSellers: bestSellers.items,
    newArrivals: newArrivals.items,
    deals: deals.items,
    bundles,
    reviews,
    videos,
    guides,
    categories,
  };
}

// Cache policy (P2-10): public pages are cacheable for 60s and vary
// by Host (the store is resolved from the Host header — a shared
// cache MUST NOT serve store A's page for store B); transactional
// and preview responses are never cached. A real CDN is an external
// provisioning step; these headers are what make the storefront
// CDN-ready.
//
// Wave 0066: when an org's CDN config is enabled, public GETs take
// their max-age from it instead — pages/media/feeds classes by
// path (defaults 60s pages / 3600s media+feeds). When no config is
// enabled the rule below is unchanged. Public responses also carry
// an ETag (first 16 hex of the body's SHA-256); a matching
// If-None-Match answers 304 with no body. Private / cookie-bearing
// responses are never given an ETag and never answer 304.
function cacheHeaders(cache, cacheSeconds = null) {
  if (typeof cacheSeconds === "number" && cache !== "private") {
    return { "cache-control": `public, max-age=${cacheSeconds}`, vary: "Host" };
  }
  if (cache === "public-60") return { "cache-control": "public, max-age=60", vary: "Host" };
  if (cache === "public-3600") return { "cache-control": "public, max-age=3600", vary: "Host" };
  return { "cache-control": "private, no-store" };
}

function sendBody(res, status, body, traceId, { contentType = "text/html; charset=utf-8", cache = "private", cacheSeconds = null, ifNoneMatch = null } = {}) {
  const headers = cacheHeaders(cache, cacheSeconds);
  let etag = null;
  if (cache !== "private" && status === 200 && typeof body === "string" && body.length > 0) {
    etag = `"${createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16)}"`;
    headers.etag = etag;
  }
  if (etag && ifNoneMatch && (ifNoneMatch.trim() === "*" || ifNoneMatch.split(",").map((t) => t.trim()).includes(etag))) {
    res.writeHead(304, {
      "x-trace-id": traceId,
      ...headers,
    });
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    "x-trace-id": traceId,
    ...headers,
  });
  res.end(body);
}

function sendHtml(res, status, html, traceId, opts) {
  sendBody(res, status, html, traceId, opts);
}

function sendRedirect(res, location, traceId, setCookie, status = 303) {
  const headers = { location, "x-trace-id": traceId, ...cacheHeaders(status === 301 ? "public-3600" : "private") };
  if (setCookie) headers["set-cookie"] = setCookie;
  res.writeHead(status, headers);
  res.end();
}

function parseCookies(header) {
  const out = {};
  for (const part of (header ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k) out[k] = decodeURIComponent(rest.join("="));
  }
  return out;
}

/** Client IP for rate limiting: first x-forwarded-for entry behind the proxy, else the socket address. */
function publicClientIp(req) {
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim().length > 0) return forwarded.split(",")[0].trim();
  return req.socket?.remoteAddress ?? "unknown";
}

/** Per-IP per-minute budget for POST /login + /signup (env-overridable for tests). */
export function publicAuthRateLimit() {
  const n = Number.parseInt(process.env.RELIABILITY_LOGIN_PER_MINUTE ?? "10", 10);
  return Number.isInteger(n) && n > 0 ? n : 10;
}

/** Durable per-IP gate for POST /login + /signup (Wave 0066).
 * Returns the 429 page HTML when the IP is blocked or over its
 * fixed window, else null. Known-good monitoring bots bypass it.
 * A limiter failure fails OPEN (logged) — the gate must never take
 * login/signup down on its own. */
async function checkPublicAuthRateLimit(pool, req, pathname) {
  const userAgent = req.headers?.["user-agent"] ?? "";
  if (isAllowlistedBot(userAgent)) return null;
  const ip = publicClientIp(req);
  const key = `ip:${ip}:${pathname}`;
  try {
    return await withTransaction(pool, async (client) => {
      const blocked = await isBlocked(client, { key, orgId: null, userAgent });
      if (blocked) {
        return `<!doctype html><title>Too many attempts</title><h1>Too many attempts</h1><p>Sign-in is temporarily blocked for this address (${escapeHtml(blocked.reason)}). Try again later.</p>`;
      }
      const result = await consumeRateLimit(client, { key, orgId: null, limit: publicAuthRateLimit(), windowSeconds: 60 });
      if (!result.allowed) {
        return `<!doctype html><title>Too many attempts</title><h1>Too many attempts</h1><p>Too many sign-in attempts from this address — try again in a minute.</p>`;
      }
      return null;
    });
  } catch (err) {
    console.error("public auth rate limit check failed", err);
    return null;
  }
}

/** Read a urlencoded form body (64 KB cap). */
function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        req.destroy();
        reject(new Error("form body too large"));
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

// A multipart/form-data upload: text fields plus one file part.
// The body is capped at 26 MB (the import engine caps the file
// itself at 25 MB). The boundary is searched as a Buffer, so
// binary file content is never decoded as text.
function readMultipartUpload(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 26 * 1024 * 1024) {
        req.destroy();
        reject(new Error("upload too large"));
      } else chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      try {
        const body = Buffer.concat(chunks);
        const contentType = req.headers["content-type"] ?? "";
        const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
        if (!boundaryMatch) throw new Error("multipart upload without a boundary");
        const boundary = boundaryMatch[1] ?? boundaryMatch[2];
        const delimiter = Buffer.from(`\r\n--${boundary}`);
        const fields = {};
        let file = null;
        const first = body.indexOf(Buffer.from(`--${boundary}`));
        if (first === -1) throw new Error("multipart upload has no parts");
        let cursor = first + 2 + boundary.length;
        for (;;) {
          if (body[cursor] === 45 && body[cursor + 1] === 45) break; // closing boundary
          if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;
          const next = body.indexOf(delimiter, cursor);
          const partEnd = next === -1 ? body.length : next;
          const part = body.subarray(cursor, partEnd);
          const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
          if (headerEnd === -1) throw new Error("malformed multipart part");
          const headers = part.subarray(0, headerEnd).toString("utf8");
          const content = part.subarray(headerEnd + 4);
          const disp = /Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/.exec(headers);
          if (!disp) throw new Error("multipart part without a disposition");
          const typeMatch = /Content-Type:\s*([^\r\n]+)/.exec(headers);
          if (disp[2] !== undefined) {
            file = { field: disp[1], filename: disp[2], contentType: (typeMatch?.[1] ?? "application/octet-stream").trim(), bytes: Buffer.from(content) };
          } else {
            fields[disp[1]] = content.toString("utf8");
          }
          if (next === -1) break;
          cursor = next + delimiter.length;
          if (body[cursor] === 45 && body[cursor + 1] === 45) break;
        }
        resolve({ fields, file });
      } catch (err) {
        reject(err);
      }
    });
  });
}

function cartCookie(token) {
  return `cart_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`;
}

function customerCookie(token) {
  return `customer_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
}

export function createStorefrontServer(pool) {
  const server = http.createServer(async (req, res) => {
    const traceId = coerceTraceId(req.headers["x-trace-id"]);
    const cookies = parseCookies(req.headers.cookie);
    // URL normalization (GET only — a POST must never be rewritten
    // into a GET): a trailing slash is stripped and the path is
    // lowercased, because slugs are lowercase kebab by schema.
    // A POST to a sloppy path falls through to a 404 instead.
    if (req.method === "GET") {
      const rawPath = new URL(req.url, "http://localhost");
      let clean = rawPath.pathname;
      if (clean !== "/" && clean.endsWith("/")) clean = clean.slice(0, -1);
      if (clean !== clean.toLowerCase()) clean = clean.toLowerCase();
      if (clean !== rawPath.pathname) {
        sendRedirect(res, clean + (rawPath.search || ""), traceId, undefined, 301);
        return;
      }
    }
    // /health is host-independent and needs no session: Cloud Run
    // probes it, and the staging smoke test uses it. It runs one
    // SELECT so a live process with a dead database reports 503
    // instead of a false 200. (NOT /healthz: Cloud Run's frontend
    // intercepts that path and answers its own 404 before the
    // container ever sees the request — proven on both staging
    // services, 7 Nov 2026.)
    if (req.method === "GET" && req.url === "/health") {
      try {
        await pool.query("SELECT 1");
        sendBody(res, 200, JSON.stringify({ ok: true }), traceId, { contentType: "application/json" });
      } catch {
        sendBody(res, 503, JSON.stringify({ ok: false }), traceId, { contentType: "application/json" });
      }
      return;
    }
    try {
      const rawUrl = new URL(req.url, "http://localhost");
      // Admin: /admin/... is host-independent — the owner proves
      // the org with an owner session cookie (owner_token), the
      // same credential as preview. No session, or an expired one,
      // is the same generic 404 as an unknown host. Admin pages
      // are never public-cached.
      if (rawUrl.pathname === "/admin" || rawUrl.pathname.startsWith("/admin/")) {
        const admin = await resolveAdminOrg(pool, cookies.owner_token);
        if (!admin) {
          sendHtml(res, 404, renderStoreNotFound(), traceId);
          return;
        }
        // Admin writes (POST /admin/theme in slice B) carry a
        // urlencoded form body, read the same way as the cart and
        // checkout forms. GETs skip the read. The catalog upload is
        // the exception: a multipart file body, read raw (up to
        // 26 MB) — its text fields become the form for the CSRF
        // check, and the file rides along in `upload`.
        let form = null;
        let upload = null;
        if (req.method === "POST" && rawUrl.pathname === "/admin/imports/upload" && (req.headers["content-type"] ?? "").startsWith("multipart/form-data")) {
          upload = await readMultipartUpload(req);
          form = new URLSearchParams(upload.fields);
        } else if (req.method === "POST") {
          form = await readFormBody(req);
        }
        const adminResult = await withOrgTx(
          pool,
          admin.orgId,
          async (client) => handleAdmin(client, admin.orgId, req, rawUrl, { form, upload, memberId: admin.memberId, traceId, ownerToken: cookies.owner_token }),
          traceId,
        );
        // P8-02: inject the session-bound CSRF token into every
        // admin POST form at render time, so no page function has
        // to thread it through (57 forms, one place). The token is
        // an HMAC of the owner session token under CSRF_SECRET.
        if (adminResult.html && process.env.CSRF_SECRET) {
          const csrfToken = createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET);
          adminResult.html = adminResult.html.replace(
            /<form method="post"[^>]*>/g,
            (tag) => `${tag}<input type="hidden" name="csrf_token" value="${csrfToken}">`,
          );
        }
        if (adminResult.redirect) {
          sendRedirect(res, adminResult.redirect, traceId, adminResult.setCookie, adminResult.status ?? 303);
          return;
        }
        // P5-10: a report export is a file download, not a page —
        // the bytes go out with a content-disposition and the
        // export's own content type.
        if (adminResult.bytes) {
          res.writeHead(adminResult.status, {
            "content-type": adminResult.contentType,
            "content-length": adminResult.bytes.length,
            "content-disposition": `attachment; filename="${adminResult.filename}"`,
            "x-trace-id": traceId,
            ...cacheHeaders("private"),
          });
          res.end(adminResult.bytes);
          return;
        }
        sendBody(res, adminResult.status, adminResult.html ?? "", traceId, { cache: "private" });
        return;
      }
      // Merchant signup + passwordless login (Wave 0064): host-
      // independent — no store exists yet for a signup, and the
      // login resolves the org from the token itself. The partner
      // routes are store-scoped instead (inside the store dispatch
      // below) because the partner token lookup needs the org.
      // Wave 0066: POST /login + /signup are durably rate-limited
      // per IP (global pre-auth bucket, org NULL) before the
      // handler runs — this gate only refuses; it never changes
      // the login/signup behaviour itself (signup-routes.mjs is
      // untouched). Known-good monitoring bots bypass the gate.
      // POST /login/mfa-verify shares the gate (its own
      // per-pathname bucket) so TOTP codes cannot be brute-forced.
      if (req.method === "POST" && (rawUrl.pathname === "/login" || rawUrl.pathname === "/signup" || rawUrl.pathname === "/login/mfa-verify")) {
        const loginLimited = await checkPublicAuthRateLimit(pool, req, rawUrl.pathname);
        if (loginLimited) {
          sendBody(res, 429, loginLimited, traceId, { cache: "private" });
          return;
        }
      }
      const publicAuth = await handlePublicAuth(pool, req, rawUrl, cookies, readFormBody);
      if (publicAuth) {
        if (publicAuth.redirect) {
          sendRedirect(res, publicAuth.redirect, traceId, publicAuth.setCookie, publicAuth.status ?? 303);
        } else {
          sendBody(res, publicAuth.status, publicAuth.html ?? "", traceId, { cache: "private" });
        }
        return;
      }
      // Preview: /preview/:storeId/... names the store in the URL,
      // and the owner proves ownership with an owner session cookie
      // (owner_token). No verified domain is needed; a missing store,
      // a missing session or another org's store is the same 404 as
      // an unknown host — nothing about it ever leaks. Preview is
      // read-only viewing: transactional paths are not available.
      const previewMatch = /^\/preview\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/.*)?$/.exec(rawUrl.pathname);
      let preview = null;
      let store = null;
      let url = rawUrl;
      if (previewMatch) {
        const owner = await pool.query("SELECT * FROM resolve_owner_session($1)", [hashCartToken(cookies.owner_token ?? "")]);
        if (owner.rows.length === 0) {
          sendHtml(res, 404, renderStoreNotFound(), traceId);
          return;
        }
        preview = { storeId: previewMatch[1], orgId: owner.rows[0].org_id };
        store = { storeId: preview.storeId, orgId: preview.orgId };
        url = new URL((previewMatch[2] || "/") + (rawUrl.search || ""), "http://localhost");
        const blocked = ["/cart", "/checkout", "/orders", "/account"];
        if (req.method !== "GET" || blocked.some((p) => url.pathname === p || url.pathname.startsWith(p + "/"))) {
          sendHtml(res, 404, renderNotFound({ store: { name: "Not found" }, tokens: resolveTokens(null), nav: [], legal: [], preview: true, message: "This is not available in preview." }), traceId);
          return;
        }
      } else {
        store = await resolveStore(pool, req.headers.host ?? "");
        if (!store) {
          sendHtml(res, 404, renderStoreNotFound(), traceId);
          return;
        }
      }
      // Wave 0066: the org's CDN config, read once per request so
      // the public-cache rule below can take its max-age from it
      // when enabled. A failure here never breaks the page — the
      // existing 60s rule stands instead.
      let cdnConfig = null;
      const result = await withStoreTx(pool, store.orgId, async (client) => {
        try {
          cdnConfig = await getCdnConfig(client, store.orgId);
        } catch {
          cdnConfig = null;
        }
        // Suspension enforcement (wave 0064): a suspended/cancelled
        // tenant's public storefront refuses with a named 403 page.
        // Owner preview is read-only and stays open, so the owner can
        // still see (and export) their own store.
        if (!preview) {
          try {
            await assertTenantActive(client, store.orgId);
          } catch (err) {
            if (err?.code === "tenant_suspended" || err?.code === "tenant_cancelled") {
              const suspended = err.code === "tenant_suspended";
              return { status: 403, html: `<!doctype html><title>Store unavailable</title><h1>This store is temporarily unavailable</h1><p>The merchant account for this store is ${suspended ? "suspended" : "cancelled"}. Please check back later.</p>` };
            }
            throw err;
          }
        }
        // The store row (name + default currency) for the shell.
        const { rows: [storeRow] } = await client.query("SELECT name, default_currency FROM stores WHERE id = $1", [store.storeId]);
        if (!storeRow) {
          // Preview naming a store this org does not own (or that
          // does not exist): the same 404, no leak.
          return { status: 404, html: renderNotFound({ store: { name: "Not found" }, tokens: resolveTokens(null), nav: [], legal: [], preview: !!preview, message: "This store does not exist." }) };
        }
        const theme = await getActiveTheme(client, store.orgId, store.storeId);
        const tokens = resolveTokens(theme);
        const currency = storeRow.default_currency;
        const navPages = await getNavPages(client, store.storeId);
        const nav = [
          { href: "/", label: "Home" },
          { href: "/shop", label: "Shop" },
          { href: "/account", label: "Account" },
          ...navPages.map((p) => ({ href: `/p/${p.slug}`, label: p.title })),
        ];
        const legal = await getLegalPages(client, store.storeId);
        const canonicalHost = await getCanonicalHost(client, store.storeId, req.headers.host ?? "");
        const ctx = { store: { ...store, name: storeRow.name }, tokens, nav, legal, preview: !!preview, currency };
        // Canonical: the primary verified domain, else the request
        // host; the clean path, no query string. Search results are
        // near-duplicates, so they are noindex (canonical stays the
        // bare /search). Preview pages are never indexed.
        ctx.canonical = buildCanonical(canonicalHost, url.pathname);
        if (url.pathname === "/search") ctx.robots = "noindex, follow";
        if (preview) ctx.robots = "noindex, nofollow";
        // Feature flags for this store (absent = the feature's
        // default behaviour). In v1 the storefront consults exactly
        // one flag: `contact_form` (off hides the contact form).
        const { rows: flagRows } = await client.query(
          "SELECT key, enabled FROM store_flags WHERE store_id = $1",
          [store.storeId],
        );
        ctx.flags = Object.fromEntries(flagRows.map((r) => [r.key, r.enabled]));
        // Shell chrome (slice 2): the announcement bar, the category
        // menu, and the per-visitor wishlist/cart counts. The counts
        // are personal, so a request carrying a cart or customer
        // cookie is never served from the public cache (see below).
        const dismissedIds = Object.keys(cookies)
          .filter((k) => k.startsWith("dismiss_ann_"))
          .map((k) => k.slice("dismiss_ann_".length));
        const ownerHash = wishlistOwnerHash(cookies);
        const guestCart = await getGuestCart(client, store.storeId, cookies.cart_token);
        const cartDetail = guestCart ? await getCartDetail(client, guestCart.id) : { lines: [], total_minor: 0 };
        ctx.chrome = {
          announcements: await listActiveAnnouncements(client, { storeId: store.storeId, dismissedIds }),
          navCategories: await listPublishedCollections(client, store.storeId, "category"),
          navCollections: await listPublishedCollections(client, store.storeId, "collection"),
          wishlistCount: await countWishlist(client, { storeId: store.storeId, ownerHash }),
          cartCount: cartDetail.lines.length,
          cartLines: cartDetail.lines,
          cartTotalMinor: cartDetail.total_minor,
          currency,
        };
        // Footer country/language picker (Wave 0060, a5): the locale
        // switcher that already lived on listings/PDP now also
        // renders in the footer, on every page, via chrome.
        {
          const { locale, locales } = await resolveLocale(client, store.storeId, url.searchParams.get("lang"));
          ctx.chrome.localeSwitcherHtml = renderLanguageSwitcher(locales, locale, url.pathname);
          ctx.chrome.locale = locale;
          // Wave 0067 (Builder D): hreflang from the store's real
          // store_locales rows, built against the canonical URL.
          // The resolved locale is the fallback when the store has
          // no rows yet — it still has that one locale.
          ctx.hreflang = buildHreflangTags(locales, ctx.canonical, locale);
        }
        // Owner-managed redirects (GET only): a renamed product or
        // page keeps its old URL working. The query string is kept.
        if (req.method === "GET") {
          const { rows: [redir] } = await client.query(
            "SELECT target_path, status_code FROM redirects WHERE store_id = $1 AND source_path = $2",
            [store.storeId, url.pathname],
          );
          if (redir) {
            return { redirect: redir.target_path + (url.search || ""), status: redir.status_code };
          }
        }
        // AI-to-AI Commerce: the UCP profile, the UCP catalog, the ACP
        // feed and the ACP/UCP checkout sessions are JSON routes on the
        // storefront — the public catalog surface and the checkout
        // chain live here. A non-agentic path falls through (null).
        if (url.pathname === "/.well-known/ucp" || url.pathname.startsWith("/ucp/") || url.pathname.startsWith("/acp/")) {
          const agentic = await handleAgentic(client, store, url, req, { baseUrl: `https://${canonicalHost}` });
          if (agentic) return agentic;
        }
        // Partner portal (Wave 0064): store-scoped — the store's
        // host gives the org the partner token lookup needs.
        const partner = await handlePartnerRoutes(client, store, ctx, req, url, cookies, readFormBody);
        if (partner) return partner;
        if (url.pathname === "/robots.txt" && req.method === "GET") {
          return { status: 200, contentType: "text/plain; charset=utf-8", body: buildRobotsTxt(canonicalHost), cache: "public-3600" };
        }
        if (url.pathname === "/sitemap.xml" && req.method === "GET") {
          const { rows: pageRows } = await client.query(
            "SELECT slug FROM pages WHERE store_id = $1 AND status = 'published' ORDER BY slug ASC LIMIT 5000",
            [store.storeId],
          );
          const { rows: productRows } = await client.query(
            "SELECT slug FROM products WHERE store_id = $1 AND status = 'active' ORDER BY slug ASC LIMIT 5000",
            [store.storeId],
          );
          const { rows: collectionRows } = await client.query(
            "SELECT kind, slug FROM collections WHERE store_id = $1 AND status = 'published' ORDER BY slug ASC LIMIT 5000",
            [store.storeId],
          );
          const { rows: postRows } = await client.query(
            "SELECT slug FROM posts WHERE store_id = $1 AND status = 'published' ORDER BY slug ASC LIMIT 5000",
            [store.storeId],
          );
          const { rows: storePageRows } = await client.query(
            "SELECT slug FROM store_pages WHERE store_id = $1 AND status = 'published' ORDER BY slug ASC LIMIT 5000",
            [store.storeId],
          );
          const { rows: policyRows } = await client.query(
            "SELECT kind FROM store_policies WHERE store_id = $1 AND status = 'published' ORDER BY kind ASC",
            [store.storeId],
          );
          const paths = [
            "/",
            "/shop",
            "/collections",
            "/categories",
            "/blog",
            "/new-arrivals",
            "/best-sellers",
            "/trending",
            "/bundles",
            "/gift-guide",
            "/gift-cards",
            "/brands",
            "/reviews",
            ...policyRows.map((r) => `/policies/${r.kind}`),
            ...pageRows.map((r) => `/p/${r.slug}`),
            ...productRows.map((r) => `/products/${r.slug}`),
            ...collectionRows.map((r) => `/${r.kind === "category" ? "categories" : "collections"}/${r.slug}`),
            ...postRows.map((r) => `/blog/${r.slug}`),
            ...storePageRows.map((r) => `/pages/${r.slug}`),
          ];
          return { status: 200, contentType: "application/xml; charset=utf-8", body: buildSitemap(canonicalHost, paths), cache: "public-3600" };
        }
        // --- PWA (§36) ---
        if (url.pathname === "/manifest.webmanifest" && req.method === "GET") {
          return {
            status: 200,
            contentType: "application/manifest+json; charset=utf-8",
            body: JSON.stringify(buildManifest(ctx.store.name, { themeColor: tokens.colors.primary, backgroundColor: tokens.colors.background })),
            cache: "public-3600",
          };
        }
        if (url.pathname === "/sw.js" && req.method === "GET") {
          return { status: 200, contentType: "text/javascript; charset=utf-8", body: SERVICE_WORKER_JS, cache: "public-3600" };
        }
        const iconMatch = /^\/icons\/icon-(192|512)\.png$/.exec(url.pathname);
        if (iconMatch && req.method === "GET") {
          return { status: 200, contentType: "image/png", body: solidPng(Number(iconMatch[1]), tokens.colors.primary), cache: "public-3600" };
        }
        if (url.pathname === "/offline" && req.method === "GET") {
          return {
            status: 200,
            html: shell({
              title: `Offline — ${ctx.store.name}`,
              brand: ctx.store.name,
              tokens,
              nav: ctx.nav,
              legal: ctx.legal,
              chrome: ctx.chrome,
              body: `<h1>You are offline</h1><p class="muted">This store needs a connection to browse and buy. Check your connection and try again.</p><p><a href="/">Try again</a></p>`,
            }),
          };
        }
        // --- Product comparison (§36) ---
        if (url.pathname === "/compare" && req.method === "GET") {
          const products = cookies.cart_token
            ? await listCompareProducts(client, store.orgId, store.storeId, hashCartToken(cookies.cart_token))
            : [];
          return { status: 200, html: renderComparePage({ ...ctx, products, currency }) };
        }
        if (url.pathname === "/compare/add" && req.method === "POST") {
          const form = await readFormBody(req);
          let setCookie;
          let token = cookies.cart_token;
          if (!token) {
            const created = await createGuestCart(client, store.storeId, currency, store.orgId);
            token = created.token;
            setCookie = cartCookie(token);
          }
          try {
            await addToCompare(client, store.orgId, store.storeId, hashCartToken(token), form.get("product_id"));
          } catch (err) {
            const products = await listCompareProducts(client, store.orgId, store.storeId, hashCartToken(token));
            return { status: 400, html: renderComparePage({ ...ctx, products, currency, error: err.message }), setCookie };
          }
          return { redirect: "/compare", setCookie };
        }
        if (url.pathname === "/compare/remove" && req.method === "POST") {
          const form = await readFormBody(req);
          if (cookies.cart_token) {
            await removeFromCompare(client, store.orgId, store.storeId, hashCartToken(cookies.cart_token), form.get("product_id"));
          }
          return { redirect: "/compare" };
        }
        // --- Concierge quiz (§36) — also the /gift-guide engine (a4).
        // One handler serves both paths: the gift finder IS the quiz.
        async function quizGet() {
          const categories = await listPublishedCollections(client, store.storeId, "category");
          return { status: 200, html: renderQuizPage({ ...ctx, categories, currency }) };
        }
        async function quizPost() {
          const form = await readFormBody(req);
          const categories = await listPublishedCollections(client, store.storeId, "category");
          const budgetRaw = (form.get("budget") ?? "").trim();
          const budgetMajor = budgetRaw === "" ? null : Number.parseInt(budgetRaw, 10);
          const values = { recipient: form.get("recipient") ?? "", occasion: form.get("occasion") ?? "", budget: budgetRaw, categorySlug: form.get("category") ?? "" };
          const errors = [];
          if (budgetRaw !== "" && (!Number.isInteger(budgetMajor) || budgetMajor < 0)) errors.push("The budget must be a whole number, or empty.");
          if (errors.length > 0) return { status: 400, html: renderQuizPage({ ...ctx, categories, currency, values, errors }) };
          let token = cookies.cart_token;
          let setCookie;
          if (!token) {
            const created = await createGuestCart(client, store.storeId, currency, store.orgId);
            token = created.token;
            setCookie = cartCookie(token);
          }
          try {
            const result = await runQuiz(client, store.orgId, store.storeId, hashCartToken(token), {
              recipient: values.recipient,
              occasion: values.occasion,
              maxPriceMinor: budgetMajor === null ? null : budgetMajor * 100,
              categorySlug: values.categorySlug === "" ? null : values.categorySlug,
            });
            return { status: 200, html: renderQuizPage({ ...ctx, categories, currency, values, result }), setCookie };
          } catch (err) {
            return { status: 400, html: renderQuizPage({ ...ctx, categories, currency, values, errors: [err.message] }), setCookie };
          }
        }
        if ((url.pathname === "/quiz" || url.pathname === "/gift-guide") && req.method === "GET") {
          return quizGet();
        }
        if ((url.pathname === "/quiz" || url.pathname === "/gift-guide") && req.method === "POST") {
          return quizPost();
        }
        // --- Bundle to cart (§36/§37) ---
        const bundleAddMatch = /^\/cart\/bundles\/([^/]+)\/add$/.exec(url.pathname);
        if (bundleAddMatch && req.method === "POST") {
          let bundle;
          try {
            bundle = await getBundle(client, store.orgId, bundleAddMatch[1]);
          } catch {
            return { status: 404, html: renderNotFound({ ...ctx, message: "This bundle does not exist." }) };
          }
          if (bundle.store_id !== store.storeId || bundle.status !== "approved") {
            return { status: 404, html: renderNotFound({ ...ctx, message: "This bundle does not exist." }) };
          }
          const { rows: members } = await client.query(
            "SELECT v.id FROM product_variants v WHERE v.id = ANY($1::uuid[]) AND v.status = 'active'",
            [bundle.member_variant_ids],
          );
          let cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          let setCookie;
          if (!cart) {
            const created = await createGuestCart(client, store.storeId, currency, store.orgId);
            cart = created.cart;
            setCookie = cartCookie(created.token);
          }
          if (members.length < 2) {
            const detail = await getCartDetail(client, cart.id);
            return { status: 400, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, error: "That bundle is no longer complete — one of its products is unavailable." }), setCookie };
          }
          for (const m of members) await addToCart(client, cart, m.id, 1, store.orgId);
          await recordEventSafe(client, store.orgId, { type: "bundle_added", sourceEventId: `bundle_add:${randomUUID()}`, occurredAt: new Date(), payload: { bundleId: bundle.id, variantIds: members.map((m) => m.id) } });
          return { redirect: "/cart", setCookie };
        }
        // --- Shoppable video engagement (§39) ---
        const videoEngagedMatch = /^\/videos\/([^/]+)\/engaged$/.exec(url.pathname);
        if (videoEngagedMatch && req.method === "POST") {
          const { rows: [video] } = await client.query(
            "SELECT id, product_id FROM ux_product_videos WHERE id = $1 AND store_id = $2 AND status = 'published'",
            [videoEngagedMatch[1], store.storeId],
          );
          if (!video) return { status: 404, body: "" };
          await recordEventSafe(client, store.orgId, { type: "video_engaged", sourceEventId: `video:${randomUUID()}`, occurredAt: new Date(), payload: { videoId: video.id, productId: video.product_id } });
          return { status: 204, body: "" };
        }
        if (url.pathname === "/") {
          const page = await getPublishedPage(client, store.storeId, "home");
          const products = await getActiveProducts(client, store.storeId);
          const sections = await loadHomeSections(client, store);
          await enrichProducts(client, store.storeId, products);
          return { status: 200, html: renderHomePage({ ...ctx, page, products, sections }) };
        }
        const pageMatch = /^\/p\/([^/]+)$/.exec(url.pathname);
        if (pageMatch) {
          const page = await getPublishedPage(client, store.storeId, decodeURIComponent(pageMatch[1]));
          if (!page) return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          const products = await getActiveProducts(client, store.storeId);
          await enrichProducts(client, store.storeId, products);
          return { status: 200, html: renderPage({ ...ctx, page, products }) };
        }
        // Multi-Store page builder pages: published store_pages
        // render server-side with the store's theme tokens.
        const storePageMatch = /^\/pages\/([^/]+)$/.exec(url.pathname);
        if (storePageMatch) {
          let rendered;
          try {
            rendered = await renderStorePage(client, store.orgId, store.storeId, decodeURIComponent(storePageMatch[1]));
          } catch {
            return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          }
          return {
            status: 200,
            html: shell({ title: `${rendered.page.title} — ${ctx.store.name}`, brand: ctx.store.name, tokens: ctx.tokens, nav: ctx.nav, legal: ctx.legal, chrome: ctx.chrome, preview: ctx.preview, canonical: ctx.canonical, robots: ctx.robots, hreflang: ctx.hreflang, body: rendered.html }),
          };
        }
        const productMatch = /^\/products\/([^/]+)$/.exec(url.pathname);
        if (productMatch) {
          const product = await getProductBySlug(client, store.storeId, decodeURIComponent(productMatch[1]));
          if (!product) return { status: 404, html: renderNotFound({ ...ctx, message: "This product does not exist." }) };
          product.shippingRules = await listShippingRules(client, store.storeId);
          // Real availability for the JSON-LD: tracked variants report
          // on-hand stock, untracked variants report nothing (the
          // field is omitted rather than invented).
          const { rows: stockRows } = await client.query(
            `SELECT v.id, (ir.id IS NOT NULL) AS tracked,
                    COALESCE(ir.available_quantity, 0) - COALESCE(ir.reserved_quantity, 0) AS on_hand
             FROM product_variants v
             LEFT JOIN inventory_records ir ON ir.variant_id = v.id AND ir.org_id = $1
             WHERE v.product_id = $2`,
            [store.orgId, product.id],
          );
          product.availabilityByVariantId = Object.fromEntries(
            stockRows.filter((r) => r.tracked).map((r) => [r.id, r.on_hand > 0]),
          );
          product.discount = await getProductDiscount(client, { storeId: store.storeId, productId: product.id });
          const reviews = await listApprovedReviews(client, product.id);
          const reviewSummary = await getReviewSummary(client, product.id);
          const sizeChart = await getSizeChartForProduct(client, product.id);
          const sizeChartHtml = sizeChart ? renderSizeChartSection(sizeChart) : "";
          const aPlus = await getPublishedAPlus(client, product.id);
          const aPlusHtml = aPlus ? renderAPlusSection(aPlus) : "";
          const voiceAssets = await getPublishedVoiceAssets(client, store.storeId, "product", product.id);
          const voiceHtml = renderVoiceSection(voiceAssets);
          const { locale, locales } = await resolveLocale(client, store.storeId, url.searchParams.get("lang"));
          const texts = await getPublishedProductTexts(client, product.id, locale);
          const displayProduct = { ...product, name: texts.name ?? product.name, description: texts.description ?? product.description };
          const languageSwitcherHtml = renderLanguageSwitcher(locales, locale, url.pathname);
          // The review form is for buyers only: the customer session
          // must belong to THIS store, and the customer must have an
          // order containing this product. Anything else gets a plain
          // message, never the form.
          let reviewForm = { canReview: false, error: "signed_out" };
          if (url.searchParams.get("review") === "submitted") reviewForm = { canReview: false, submitted: true };
          else {
            const session = await resolveCustomerSession(client, cookies.customer_token);
            if (session && session.store_id === store.storeId) {
              const order = await findPurchasedOrder(client, session.customer_id, product.id);
              reviewForm = order ? { canReview: true, error: null } : { canReview: false, error: "not_purchased" };
            }
          }
          const recommendations = await getRecommendations(client, store.orgId, store.storeId, product.id);
          for (const rec of recommendations) await recordRecommendationEvent(client, store.orgId, rec.id, "shown");
          const recommendationsHtml = renderRecommendationsSection(recommendations, { currency: product.variants[0]?.currency ?? "USD" });
          // §39: explicit actions on the PDP, best-effort.
          const selectedVariantId = url.searchParams.get("variant");
          if (selectedVariantId && product.variants.some((v) => v.id === selectedVariantId)) {
            await recordEventSafe(client, store.orgId, { type: "variant_selected", sourceEventId: `variant:${randomUUID()}`, occurredAt: new Date(), payload: { productId: product.id, variantId: selectedVariantId } });
          }
          const recId = url.searchParams.get("rec");
          if (recId) {
            try {
              const rec = await getRecommendation(client, store.orgId, recId);
              if (rec.source_product_id === product.id) {
                await recordEventSafe(client, store.orgId, { type: "recommendation_clicked", sourceEventId: `rec:${randomUUID()}`, occurredAt: new Date(), payload: { recommendationId: rec.id, sourceProductId: rec.source_product_id, recommendedProductId: rec.recommended_product_id } });
              }
            } catch { /* the click is advisory — the page still renders */ }
          }
          const bundles = await listApprovedBundlesForProduct(client, store.storeId, product.id);
          for (const b of bundles) {
            await recordEventSafe(client, store.orgId, { type: "bundle_viewed", sourceEventId: `bundle_view:${randomUUID()}`, occurredAt: new Date(), payload: { bundleId: b.id, productId: product.id } });
          }
          const videos = await listPublishedVideos(client, store.storeId, product.id);
          const videosHtml = renderVideosSection(videos);
          const bundleHtml = renderBundleSection(bundles, { currency });
          // Wave 0063: fit recommendation + approved creator
          // content. Best-effort — a failure here never breaks the
          // PDP; the sections simply render empty.
          let fitHtml = "";
          let creatorHtml = "";
          try {
            const pdpSession = await resolveCustomerSession(client, cookies.customer_token);
            const pdpCustomerId = pdpSession && pdpSession.store_id === store.storeId ? pdpSession.customer_id : null;
            const { fit, creatorContent } = await getFitAndCreatorForPdp(client, store.orgId, store.storeId, product.id, pdpCustomerId);
            fitHtml = renderPdpFitSection(fit);
            creatorHtml = renderPdpCreatorSection(creatorContent);
          } catch { /* PDP renders without the 0063 sections */ }
          // PDP gallery (Wave 0060, a1): product_media, primary
          // first, then position order; alt text from the row.
          const { rows: media } = await client.query(
            `SELECT id, source_url, alt_text, media_type, is_primary, position
               FROM product_media WHERE product_id = $1 ORDER BY is_primary DESC, position ASC`,
            [product.id],
          );
          // Delivery promise (Wave 0062): only when the shopper
          // gave a destination country (?country=XX) — the country
          // is otherwise unknown on the PDP, so no promise is
          // computed and the static line stays. Best-effort: a
          // failed lookup never breaks the page.
          let deliveryPromise;
          const countryParam = (url.searchParams.get("country") ?? "").trim().toUpperCase();
          if (/^[A-Z]{2}$/.test(countryParam)) {
            try {
              await getOrSeedTransitEstimates(client, store.orgId);
              const { rows: [offer] } = await client.query(
                `SELECT so.id FROM supplier_offers so
                   JOIN product_variants pv ON pv.id = so.variant_id
                   WHERE pv.product_id = $1 AND so.is_primary = true
                   ORDER BY so.created_at ASC LIMIT 1`,
                [product.id],
              );
              deliveryPromise = offer
                ? await computePromise(client, store.orgId, { storeId: store.storeId, supplierOfferId: offer.id, countryCode: countryParam, placedAt: new Date() })
                : { promisedFrom: null, promisedTo: null, reason: "promise_unknown: no_supplier_offer" };
            } catch { deliveryPromise = undefined; }
          }
          // Wave 0067 (Builder A): availability + digital-delivery
          // disclosure for the PDP. Best-effort — a failure here
          // never breaks the PDP; the section simply renders empty.
          // The variant rows carry availability_kind + available_from
          // and the product carries product_kind; charge timing is
          // shown for preorder/backorder variants (charge_on_ship:
          // authorized now, charged on shipment).
          let s67Html = "";
          try {
            const { rows: [kindRow] } = await client.query(
              "SELECT product_kind FROM products WHERE id = $1",
              [product.id],
            );
            const { rows: availabilityRows } = await client.query(
              `SELECT id, sku, availability_kind, available_from
                 FROM product_variants WHERE product_id = $1 AND status = 'active' ORDER BY sku ASC`,
              [product.id],
            );
            const productKind = kindRow?.product_kind ?? "physical";
            // The digital note is per product, not per variant; the
            // preorder/backorder lines are per variant.
            const digitalNote = productKind === "digital"
              ? renderAvailabilityDisclosure({ availabilityKind: "in_stock", productKind })
              : "";
            const preorderLines = availabilityRows
              .filter((v) => v.availability_kind === "preorder" || v.availability_kind === "backorder")
              .map((v) => renderAvailabilityDisclosure({
                availabilityKind: v.availability_kind,
                availableFrom: v.available_from instanceof Date ? v.available_from.toISOString().slice(0, 10) : v.available_from,
                chargeTiming: "charge_on_ship",
                // The digital note is already rendered once above;
                // the per-variant line carries kind + date + timing.
                productKind: "physical",
              }));
            s67Html = [digitalNote, ...preorderLines].filter(Boolean).join("\n");
          } catch { s67Html = ""; }
          return { status: 200, html: renderProductPage({ ...ctx, product: { ...displayProduct, deliveryPromise }, reviews, reviewSummary, reviewForm, sizeChartHtml, aPlusHtml, voiceHtml, languageSwitcherHtml, recommendationsHtml, videosHtml, bundleHtml, media, fitHtml, creatorHtml, s67Html }) };
        }
        const reviewMatch = /^\/products\/([^/]+)\/reviews$/.exec(url.pathname);
        if (reviewMatch && req.method === "POST") {
          const product = await getProductBySlug(client, store.storeId, decodeURIComponent(reviewMatch[1]));
          if (!product) return { status: 404, html: renderNotFound({ ...ctx, message: "This product does not exist." }) };
          const session = await resolveCustomerSession(client, cookies.customer_token);
          const reviews = await listApprovedReviews(client, product.id);
          const reviewSummary = await getReviewSummary(client, product.id);
          const sizeChart = await getSizeChartForProduct(client, product.id);
          const sizeChartHtml = sizeChart ? renderSizeChartSection(sizeChart) : "";
          const aPlus = await getPublishedAPlus(client, product.id);
          const aPlusHtml = aPlus ? renderAPlusSection(aPlus) : "";
          const voiceAssets = await getPublishedVoiceAssets(client, store.storeId, "product", product.id);
          const voiceHtml = renderVoiceSection(voiceAssets);
          const { locale, locales } = await resolveLocale(client, store.storeId, url.searchParams.get("lang"));
          const texts = await getPublishedProductTexts(client, product.id, locale);
          const displayProduct = { ...product, name: texts.name ?? product.name, description: texts.description ?? product.description };
          const languageSwitcherHtml = renderLanguageSwitcher(locales, locale, url.pathname);
          const fail = (error) => ({
            status: 200,
            html: renderProductPage({ ...ctx, product: displayProduct, reviews, reviewSummary, sizeChartHtml, aPlusHtml, voiceHtml, languageSwitcherHtml, reviewForm: { canReview: false, error } }),
          });
          if (!session || session.store_id !== store.storeId) return fail("signed_out");
          const form = await readFormBody(req);
          try {
            await submitReview(client, store.orgId, store.storeId, product.id, session.customer_id, {
              rating: Number(form.get("rating")),
              title: (form.get("title") ?? "").trim() || null,
              body: (form.get("body") ?? "").trim(),
            });
          } catch (err) {
            if (err?.code === "not_purchased" || err?.code === "already_reviewed") return fail(err.code);
            return fail("invalid");
          }
          return { status: 303, redirect: `/products/${encodeURIComponent(product.slug)}?review=submitted` };
        }
        if (url.pathname === "/shop") {
          const params = parseListingParams(url);
          // An affiliate link (?ref=CODE): first-touch, recorded against
          // the visitor's cart session. Never breaks the shop page.
          const ref = url.searchParams.get("ref");
          if (ref && cookies.cart_token) {
            try {
              await recordAffiliateClick(client, store.orgId, { code: ref, sessionTokenHash: hashCartToken(cookies.cart_token) });
            } catch { /* the click is advisory — the shop still renders */ }
          }
          const listing = await listProducts(client, store.storeId, { ...params, perPage: 12 });
          await enrichProducts(client, store.storeId, listing.items);
          const facets = await getFacets(client, store.storeId, params);
          // §39: explicit actions, best-effort — a recording failure
          // never breaks the listing.
          if (params.q) {
            await recordEventSafe(client, store.orgId, { type: "search_submitted", sourceEventId: `search:${randomUUID()}`, occurredAt: new Date(), payload: { q: params.q } });
          }
          if (params.categories.length > 0 || params.minPrice !== null || params.maxPrice !== null || params.ratingMin !== null || params.availability !== null) {
            await recordEventSafe(client, store.orgId, { type: "filter_applied", sourceEventId: `filter:${randomUUID()}`, occurredAt: new Date(), payload: { categories: params.categories, minPrice: params.minPrice, maxPrice: params.maxPrice, ratingMin: params.ratingMin, availability: params.availability } });
          }
          return { status: 200, html: renderListing({ ...ctx, heading: "Shop", base: "/shop", params, listing, facets }) };
        }
        if (url.pathname === "/search/suggest" && req.method === "GET") {
          const result = await suggestSearch(client, store.storeId, url.searchParams.get("q") ?? "");
          return { status: 200, body: JSON.stringify(result), contentType: "application/json" };
        }
        if (url.pathname === "/search") {
          const params = parseListingParams(url);
          const listing = await listProducts(client, store.storeId, { ...params, perPage: 12 });
          await enrichProducts(client, store.storeId, listing.items);
          const facets = await getFacets(client, store.storeId, params);
          if (params.q) {
            await recordEventSafe(client, store.orgId, { type: "search_submitted", sourceEventId: `search:${randomUUID()}`, occurredAt: new Date(), payload: { q: params.q } });
          }
          if (params.categories.length > 0 || params.minPrice !== null || params.maxPrice !== null || params.ratingMin !== null || params.availability !== null) {
            await recordEventSafe(client, store.orgId, { type: "filter_applied", sourceEventId: `filter:${randomUUID()}`, occurredAt: new Date(), payload: { categories: params.categories, minPrice: params.minPrice, maxPrice: params.maxPrice, ratingMin: params.ratingMin, availability: params.availability } });
          }
          return { status: 200, html: renderSearchPage({ ...ctx, q: params.q, params, listing, facets }) };
        }
        if (url.pathname === "/voice-search" && req.method === "POST") {
          const form = await readFormBody(req);
          const audioRef = (form.get("audio_ref") ?? "").trim();
          if (!audioRef) return { status: 303, redirect: "/search" };
          const transcript = await transcribeSearchQuery(client, store.orgId, { storeId: store.storeId, audioRef });
          return { status: 303, redirect: `/search?q=${encodeURIComponent(transcript)}` };
        }
        if (url.pathname === "/collections" || url.pathname === "/categories") {
          const kind = url.pathname === "/categories" ? "category" : "collection";
          const collections = await listPublishedCollections(client, store.storeId, kind);
          return {
            status: 200,
            html: renderCollectionsOverview({
              ...ctx,
              heading: kind === "category" ? "Categories" : "Collections",
              base: url.pathname,
              kind,
              collections,
            }),
          };
        }
        const collectionMatch = /^\/(collections|categories)\/([^/]+)$/.exec(url.pathname);
        if (collectionMatch) {
          const kind = collectionMatch[1] === "categories" ? "category" : "collection";
          const collection = await getPublishedCollection(client, store.storeId, kind, decodeURIComponent(collectionMatch[2]));
          if (!collection) return { status: 404, html: renderNotFound({ ...ctx, message: "This collection does not exist." }) };
          const params = parseListingParams(url);
          const listing = await listProducts(client, store.storeId, { ...params, perPage: 12, collectionId: collection.id });
          const { locale, locales } = await resolveLocale(client, store.storeId, url.searchParams.get("lang"));
          const collectionTitle = (await getPublishedTranslation(client, { subjectType: "collection", subjectId: collection.id, field: "title", locale })) ?? collection.title;
          listing.items = await applyProductTranslations(client, listing.items, locale);
          await enrichProducts(client, store.storeId, listing.items);
          const languageSwitcherHtml = renderLanguageSwitcher(locales, locale, url.pathname);
          return {
            status: 200,
            html: renderListing({
              ...ctx,
              heading: collectionTitle,
              languageSwitcherHtml,
              base: url.pathname,
              params,
              listing,
              intro: collection.description,
            }),
          };
        }
        if (url.pathname === "/blog") {
          const posts = await listPublishedPosts(client, store.storeId);
          return { status: 200, html: renderBlogList({ ...ctx, posts }) };
        }
        const blogMatch = /^\/blog\/([^/]+)$/.exec(url.pathname);
        if (blogMatch) {
          const post = await getPublishedPostBySlug(client, store.storeId, decodeURIComponent(blogMatch[1]));
          if (!post) return { status: 404, html: renderNotFound({ ...ctx, message: "This post does not exist." }) };
          return { status: 200, html: renderBlogPost({ ...ctx, post }) };
        }
        if (url.pathname === "/new-arrivals") {
          const params = parseListingParams(url);
          const listing = await listProducts(client, store.storeId, { ...params, perPage: 12, sort: "newest" });
          await enrichProducts(client, store.storeId, listing.items);
          return { status: 200, html: renderListing({ ...ctx, heading: "New arrivals", base: "/new-arrivals", params, listing }) };
        }
        if (url.pathname === "/best-sellers" || url.pathname === "/trending") {
          const params = parseListingParams(url);
          const since = url.pathname === "/trending" ? new Date(Date.now() - 30 * 24 * 3600 * 1000) : null;
          const listing = await listBestSellers(client, store.storeId, { since, perPage: 12, page: params.page ?? 1 });
          await enrichProducts(client, store.storeId, listing.items);
          return {
            status: 200,
            html: renderListing({
              ...ctx,
              heading: url.pathname === "/trending" ? "Trending" : "Best sellers",
              base: url.pathname,
              params,
              listing,
              hideFilters: true,
              emptyMessage: "No sales in this window yet — best sellers appear here once customers start buying.",
            }),
          };
        }
        if (url.pathname === "/deals" || url.pathname === "/sale") {
          const params = parseListingParams(url);
          const listing = await listDiscountedProducts(client, { storeId: store.storeId, page: params.page, perPage: 12 });
          await enrichProducts(client, store.storeId, listing.items);
          return {
            status: 200,
            html: renderListing({
              ...ctx,
              heading: url.pathname === "/sale" ? "Sale" : "Deals",
              base: url.pathname,
              params,
              listing,
              hideFilters: true,
              emptyMessage: "No discounted products right now — discounts appear here when the store runs a real promotion.",
            }),
          };
        }
        async function cartPreview(cart, detail) {
          if (!cart || detail.lines.length === 0) return { discountMinor: 0, appliedPromotions: [] };
          const preview = await evaluatePromotions(client, {
            storeId: store.storeId,
            currency,
            lines: detail.lines.map((l) => ({
              productId: l.product_id,
              variantId: l.variant_id,
              quantity: l.quantity,
              unitPriceMinor: l.unit_price_minor,
            })),
            subtotalMinor: detail.total_minor,
            couponCode: cart.coupon_code,
            customerId: cart.customer_id ?? null,
          });
          return { discountMinor: preview.discountMinor, appliedPromotions: preview.applied };
        }
        if (url.pathname === "/cart" && req.method === "GET") {
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          const detail = cart ? await getCartDetail(client, cart.id) : { lines: [], total_minor: 0 };
          const shippingRules = await listShippingRules(client, store.storeId);
          const preview = await cartPreview(cart, detail);
          const cartRecommendations = detail.lines.length > 0 ? await getRecommendations(client, store.orgId, store.storeId, detail.lines[0].product_id) : [];
          const cartRecommendationsHtml = renderRecommendationsSection(cartRecommendations, { sourceLabel: "You may also like", currency });
          return { status: 200, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, shippingRules, ...preview, couponCode: cart?.coupon_code ?? null, recommendationsHtml: cartRecommendationsHtml }) };
        }
        if (url.pathname === "/cart/coupon" && req.method === "POST") {
          const form = await readFormBody(req);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          if (!cart) return { redirect: "/cart" };
          const applied = await applyCouponToCart(client, cart, form.get("code") ?? "");
          if (!applied.ok) {
            const detail = await getCartDetail(client, cart.id);
            const shippingRules = await listShippingRules(client, store.storeId);
            const preview = await cartPreview(cart, detail);
            return { status: 200, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, shippingRules, ...preview, couponCode: cart.coupon_code ?? null, couponError: applied.couponError }) };
          }
          return { redirect: "/cart" };
        }
        if (url.pathname === "/cart/coupon/remove" && req.method === "POST") {
          await readFormBody(req);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          if (cart) await removeCouponFromCart(client, cart);
          return { redirect: "/cart" };
        }
        if (url.pathname === "/cart/add" && req.method === "POST") {
          const form = await readFormBody(req);
          const quantity = Number.parseInt(form.get("quantity") ?? "1", 10);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          let activeCart = cart;
          let setCookie;
          if (!activeCart) {
            const created = await createGuestCart(client, store.storeId, currency, store.orgId);
            activeCart = created.cart;
            setCookie = cartCookie(created.token);
          }
          try {
            await addToCart(client, activeCart, form.get("variant_id"), quantity, store.orgId);
          } catch (err) {
            const detail = await getCartDetail(client, activeCart.id);
            return { status: 400, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, error: err.message }), setCookie };
          }
          return { redirect: "/cart", setCookie };
        }
        if (url.pathname === "/cart/buy-now" && req.method === "POST") {
          const form = await readFormBody(req);
          const quantity = Number.parseInt(form.get("quantity") ?? "1", 10);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          let activeCart = cart;
          let setCookie;
          if (!activeCart) {
            const created = await createGuestCart(client, store.storeId, currency, store.orgId);
            activeCart = created.cart;
            setCookie = cartCookie(created.token);
          }
          try {
            await addToCart(client, activeCart, form.get("variant_id"), quantity, store.orgId);
            const checkout = await createCheckoutForCart(client, activeCart, store.orgId);
            return { redirect: `/checkout/${checkout.id}`, setCookie };
          } catch (err) {
            const detail = await getCartDetail(client, activeCart.id);
            return { status: 400, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, error: err.message }), setCookie };
          }
        }
        const saveMatch = /^\/cart\/items\/([^/]+)\/save-for-later$/.exec(url.pathname);
        if (saveMatch && req.method === "POST") {
          await readFormBody(req);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          if (!cart) return { redirect: "/cart" };
          const { rows: [line] } = await client.query(
            "SELECT v.product_id FROM cart_items ci JOIN product_variants v ON v.id = ci.variant_id WHERE ci.id = $1 AND ci.cart_id = $2",
            [saveMatch[1], cart.id],
          );
          if (line) {
            const hash = wishlistOwnerHash(cookies);
            if (hash) await addToWishlist(client, { orgId: store.orgId, storeId: store.storeId, ownerHash: hash, productId: line.product_id });
            await removeLine(client, cart.id, saveMatch[1]);
          }
          return { redirect: "/cart" };
        }
        if (url.pathname === "/track-order" && req.method === "GET") {
          return { status: 200, html: renderTrackOrderPage({ ...ctx, order: null, error: null }) };
        }
        // Wave 0074: public shipment lookup by tracking number +
        // order number. A wrong tracking number and a wrong order
        // number give the SAME "not found" answer — never an
        // enumeration oracle, never another customer's data.
        if (url.pathname === "/track" && req.method === "GET") {
          const trackingId = url.searchParams.get("tracking_id") ?? "";
          const orderRef = url.searchParams.get("order_ref") ?? "";
          if (!trackingId || !orderRef) {
            return { status: 200, html: renderTrackOrderPage({ ...ctx, order: null, error: "Enter a tracking number and an order number to look up a shipment.", trackForm: true }) };
          }
          const order = await lookupShipmentByTrackingAndOrderRef(client, {
            storeId: store.storeId,
            trackingNumber: trackingId,
            orderNumber: orderRef,
          });
          if (!order) {
            return { status: 200, html: renderTrackOrderPage({ ...ctx, order: null, error: "No shipment matches that tracking number and order number.", trackForm: true }) };
          }
          return { status: 200, html: renderTrackOrderPage({ ...ctx, order, error: null, trackForm: true }) };
        }
        if (url.pathname === "/track-order" && req.method === "POST") {
          const form = await readFormBody(req);
          const order = await lookupOrderByNumberAndEmail(client, {
            storeId: store.storeId,
            orderNumber: form.get("order_number") ?? "",
            email: form.get("email") ?? "",
          });
          if (!order) {
            return { status: 200, html: renderTrackOrderPage({ ...ctx, order: null, error: "No order matches that number and email." }) };
          }
          return { status: 200, html: renderTrackOrderPage({ ...ctx, order, error: null }) };
        }
        const statusMatch = /^\/order-status\/([^/]+)$/.exec(url.pathname);
        if (statusMatch && req.method === "GET") {
          const order = await getOrderByIdForTracking(client, {
            storeId: store.storeId,
            orderId: statusMatch[1],
            cartTokenHash: hashCartToken(cookies.cart_token ?? ""),
          });
          if (!order) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          return { status: 200, html: renderOrderStatusPage({ ...ctx, order }) };
        }
        // Wave 0074: /orders/:id/track — the same timeline as
        // /order-status, under the same cart-token gate
        // (getOrderByIdForTracking). An order id alone opens
        // nothing; the NDR notice rides along when a case is open.
        const orderTrackMatch = /^\/orders\/([^/]+)\/track$/.exec(url.pathname);
        if (orderTrackMatch && req.method === "GET") {
          const order = await getOrderByIdForTracking(client, {
            storeId: store.storeId,
            orderId: orderTrackMatch[1],
            cartTokenHash: hashCartToken(cookies.cart_token ?? ""),
          });
          if (!order) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          return { status: 200, html: renderOrderStatusPage({ ...ctx, order }) };
        }
        const updateMatch = /^\/cart\/items\/([^/]+)\/update$/.exec(url.pathname);
        if (updateMatch && req.method === "POST") {
          const form = await readFormBody(req);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          if (!cart) return { redirect: "/cart" };
          try {
            await updateLineQuantity(client, cart.id, updateMatch[1], Number.parseInt(form.get("quantity") ?? "", 10));
          } catch (err) {
            const detail = await getCartDetail(client, cart.id);
            return { status: 400, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, error: err.message }) };
          }
          return { redirect: "/cart" };
        }
        const removeMatch = /^\/cart\/items\/([^/]+)\/remove$/.exec(url.pathname);
        if (removeMatch && req.method === "POST") {
          await readFormBody(req);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          if (!cart) return { redirect: "/cart" };
          try {
            await removeLine(client, cart.id, removeMatch[1]);
          } catch (err) {
            const detail = await getCartDetail(client, cart.id);
            return { status: 400, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, error: err.message }) };
          }
          return { redirect: "/cart" };
        }
        if (url.pathname === "/wishlist/add" && req.method === "POST") {
          const form = await readFormBody(req);
          const productId = form.get("product_id") ?? "";
          const variantId = form.get("variant_id") || null;
          // No owner token yet: open a guest cart so the wishlist has
          // an owner hash to key on (the same cookie the cart uses).
          let setCookie;
          let token = cookies.cart_token;
          if (!cookies.customer_token && !token) {
            const created = await createGuestCart(client, store.storeId, currency, store.orgId);
            token = created.token;
            setCookie = cartCookie(token);
          }
          const hash = wishlistOwnerHash({ customer_token: cookies.customer_token, cart_token: token });
          const added = await addToWishlist(client, { orgId: store.orgId, storeId: store.storeId, ownerHash: hash, productId, variantId });
          if (!added) return { status: 404, html: renderNotFound({ ...ctx, message: "This product does not exist." }), setCookie };
          return { redirect: "/account/wishlist", setCookie };
        }
        if (url.pathname === "/wishlist/remove" && req.method === "POST") {
          const form = await readFormBody(req);
          const hash = wishlistOwnerHash(cookies);
          if (hash) await removeFromWishlist(client, { storeId: store.storeId, ownerHash: hash, productId: form.get("product_id") ?? "" });
          return { redirect: "/account/wishlist" };
        }
        if (url.pathname === "/account/wishlist" && req.method === "GET") {
          const hash = wishlistOwnerHash(cookies);
          const items = hash ? await listWishlist(client, { storeId: store.storeId, ownerHash: hash }) : [];
          return { status: 200, html: renderWishlistPage({ ...ctx, items, currency }) };
        }
        if (url.pathname === "/cart/checkout" && req.method === "POST") {
          await readFormBody(req);
          const cart = await getGuestCart(client, store.storeId, cookies.cart_token);
          if (!cart) return { redirect: "/cart" };
          try {
            const checkout = await createCheckoutForCart(client, cart, store.orgId);
            return { redirect: `/checkout/${checkout.id}` };
          } catch (err) {
            const detail = await getCartDetail(client, cart.id);
            return { status: 400, html: renderCartPage({ ...ctx, lines: detail.lines, totalMinor: detail.total_minor, error: err.message }) };
          }
        }
        // Duty estimate (Wave 0062): best-effort only, for the
        // checkout re-render after a failed place attempt — the
        // country is known only once the form is filled. The
        // estimate uses the lines' goods total and runs only when
        // every line shares one stored hs_code; anything else (or
        // any error) yields null and the checkout still renders.
        const dutyEstimateForCheckout = async (checkoutDetail, countryCode) => {
          try {
            if (!/^[A-Z]{2}$/.test(countryCode ?? "")) return null;
            await getOrSeedDutyRates(client, store.orgId);
            const goodsMinor = checkoutDetail.lines.reduce((n, l) => n + (l.line_total_minor ?? 0), 0);
            const { rows: hsRows } = await client.query(
              `SELECT DISTINCT p.hs_code FROM products p
                 JOIN product_variants v ON v.product_id = p.id
                 JOIN checkout_lines cl ON cl.variant_id = v.id
                 WHERE cl.checkout_id = $1`,
              [checkoutDetail.session.id],
            );
            const codes = hsRows.map((r) => r.hs_code).filter(Boolean);
            if (new Set(codes).size !== 1) {
              return { dutyMinor: null, note: codes.length === 0 ? "duty_unknown: no_hs_code" : "duty_unknown: mixed_hs_codes" };
            }
            return estimateDuty(client, store.orgId, {
              storeId: store.storeId,
              countryCode,
              goodsMinor,
              currency: checkoutDetail.session.currency,
              hsCode: codes[0],
            });
          } catch { return null; }
        };
        const checkoutMatch = /^\/checkout\/([^/]+)$/.exec(url.pathname);
        if (checkoutMatch && req.method === "GET") {
          const checkout = await getCheckoutDetail(client, store.storeId, checkoutMatch[1]);
          if (!checkout) return { status: 404, html: renderNotFound({ ...ctx, message: "This checkout does not exist." }) };
          if (checkout.session.expires_at <= new Date()) {
            return { status: 200, html: renderCheckoutExpiredPage({ ...ctx }) };
          }
          return { status: 200, html: renderCheckoutPage({ ...ctx, checkout }) };
        }
        const placeMatch = /^\/checkout\/([^/]+)\/place$/.exec(url.pathname);
        if (placeMatch && req.method === "POST") {
          const form = await readFormBody(req);
          const checkout = await getCheckoutDetail(client, store.storeId, placeMatch[1]);
          if (!checkout) return { status: 404, html: renderNotFound({ ...ctx, message: "This checkout does not exist." }) };
          if (checkout.session.expires_at <= new Date()) {
            return { status: 200, html: renderCheckoutExpiredPage({ ...ctx }) };
          }
          const validation = validateCheckoutForm(form);
          if (!validation.ok) {
            return { status: 400, html: renderCheckoutPage({ ...ctx, checkout, values: validation.values, errors: validation.errors, dutyEstimate: await dutyEstimateForCheckout(checkout, validation.values.country) }) };
          }
          try {
            // Loyalty redemption (Wave 0063): optional form fields.
            // Malformed values are ignored (no redemption) rather
            // than failing the placement; a well-formed but invalid
            // redemption (unknown card, short balance, margin
            // floor) refuses the placement with the engine's coded
            // error, surfaced below as a checkout error.
            const parsePositiveIntField = (name) => {
              const raw = (form.get(name) ?? "").trim();
              if (raw === "") return 0;
              const n = Number(raw);
              return Number.isInteger(n) && n > 0 ? n : 0;
            };
            const redemptionOptions = {
              giftCardCode: (form.get("gift_card_code") ?? "").trim() || null,
              storeCreditMinor: parsePositiveIntField("store_credit_minor"),
              loyaltyPoints: parsePositiveIntField("loyalty_points"),
            };
            const { order, customerId } = await placeOrder(client, store.orgId, checkout, validation.values, redemptionOptions);
            // Order-confirmation notification (Wave 0060): queued
            // once per order, idempotent on order_confirmation:<id>.
            // Advisory — queueNotification never throws for the
            // caller, and a missing notifications module (Builder C
            // lands it in parallel) simply means nothing is queued
            // yet; the order still succeeds.
            try {
              const { rows: [placed] } = await client.query(
                "SELECT id, order_number, total_minor, currency FROM merchant_orders WHERE id = $1",
                [order.id],
              );
              if (placed) {
                await queueOrderConfirmationNotification(client, store.orgId, {
                  order: placed,
                  email: validation.values.email,
                  storeId: store.storeId,
                });
              }
            } catch { /* advisory only */ }
            // The order is placed: attribute it to its affiliate (first
            // touch), split its lines per vendor, and record its channel.
            // All three are advisory — a failure here never loses the order.
            try {
              const sessionHash = hashCartToken(cookies.cart_token ?? "");
              if (sessionHash) {
                await attributeOrderToAffiliate(client, store.orgId, { orderId: order.id, sessionTokenHash: sessionHash });
                await splitOrderByVendor(client, store.orgId, order.id);
                await recordOrderChannel(client, store.orgId, { orderId: order.id, channel: "web", source: "storefront" });
              }
            } catch { /* advisory only */ }
            const customerToken = await ensureCustomerSession(client, store.orgId, store.storeId, customerId, cookies.customer_token);
            if (customerToken && cookies.cart_token) {
              await mergeGuestWishlist(client, { storeId: store.storeId, guestHash: hashCartToken(cookies.cart_token), customerHash: hashCartToken(customerToken) });
            }
            return {
              redirect: `/orders/${order.id}`,
              setCookie: customerToken ? [customerCookie(customerToken)] : undefined,
            };
          } catch (err) {
            return { status: 400, html: renderCheckoutPage({ ...ctx, checkout, values: validation.values, errors: [err.message], dutyEstimate: await dutyEstimateForCheckout(checkout, validation.values.country) }) };
          }
        }
        const orderMatch = /^\/orders\/([^/]+)$/.exec(url.pathname);
        if (orderMatch && req.method === "GET") {
          const confirmation = await getOrderConfirmation(client, store.storeId, hashCartToken(cookies.cart_token ?? ""), orderMatch[1]);
          if (!confirmation) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          const payment = await getPaymentState(client, confirmation.order.id);
          return { status: 200, html: renderOrderPage({ ...ctx, ...confirmation, payment }) };
        }
        // --- Wave 0060 missing routes (a4) ---
        if (url.pathname === "/bundles" && req.method === "GET") {
          const bundles = await listApprovedBundles(client, store.storeId);
          return { status: 200, html: renderBundlesPage({ ...ctx, bundles, currency }) };
        }
        if (url.pathname === "/gift-cards" && req.method === "GET") {
          return { status: 200, html: renderGiftCardsPage({ ...ctx, currency }) };
        }
        // --- Wave 0067 (Builder B): live commerce shoppable feed ---
        // GET /live — scheduled + live + replay events with their
        // pinned products. In-platform only: provider sync is
        // BLOCKED_BY_PROVIDER, so no event here ever claims an
        // external (Meta / TikTok / Instagram / YouTube) stream.
        if (url.pathname === "/live" && req.method === "GET") {
          const feed = await getShoppableFeed(client, store.orgId, store.storeId);
          const body = `
<h1>Live shopping</h1>
<p>Live events from this store, with the products pinned to each one. Events stream in-platform only — no external provider sync exists (Meta is reporting-only; there is no TikTok, Instagram Shopping or YouTube connector).</p>
${feed.length === 0 ? "<p>No live events scheduled yet.</p>" : feed.map((event) => `
<section>
<h2>${escapeHtml(event.title)}</h2>
<p>Status: <strong>${escapeHtml(event.status)}</strong> &middot; Scheduled: ${escapeHtml(new Date(event.scheduledAt).toISOString().slice(0, 16).replace("T", " "))}${event.startedAt ? ` &middot; Started: ${escapeHtml(new Date(event.startedAt).toISOString().slice(0, 16).replace("T", " "))}` : ""}${event.endedAt ? ` &middot; Ended: ${escapeHtml(new Date(event.endedAt).toISOString().slice(0, 16).replace("T", " "))}` : ""}</p>
${event.pins.length === 0 ? "<p>No products pinned to this event yet.</p>" : `<ul>${event.pins.map((pin) => `<li><a href="/products/${escapeHtml(pin.productSlug)}">${escapeHtml(pin.productName)}</a>${pin.priceMinor === null ? " — price not listed" : ` — ${(pin.priceMinor / 100).toFixed(2)} ${escapeHtml(currency)}`}</li>`).join("")}</ul>`}
</section>`).join("")}
<p><a href="/shop">Browse the shop</a></p>`;
          return { status: 200, html: shell({ ...ctx, title: `Live shopping — ${ctx.store.name}`, brand: ctx.store.name, body }) };
        }
        // --- Wave 0063: gift-card purchase + balance lookup ---
        if (url.pathname === "/gift-cards/purchase" && req.method === "POST") {
          if (preview) return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          const form = await readFormBody(req);
          const amountMinor = parseAmountMinor(form.get("amount") ?? "");
          const purchaseCurrency = ((form.get("currency") ?? "").trim().toUpperCase()) || currency;
          const fail = (error) => ({ status: 200, html: renderGiftCardsPage({ ...ctx, currency, error }) });
          if (amountMinor === null) return fail("Enter a gift-card amount like 25.00 (more than zero).");
          if (!/^[A-Z]{3}$/.test(purchaseCurrency)) return fail("Currency must be a 3-letter code (e.g. USD).");
          let provider;
          try {
            provider = getTestProvider();
          } catch (err) {
            return fail(err.message);
          }
          const session = await resolveCustomerSession(client, cookies.customer_token);
          let buyerCustomerId = null;
          let buyerEmail = (form.get("email") ?? "").trim().toLowerCase();
          if (session && session.store_id === store.storeId) {
            buyerCustomerId = session.customer_id;
            const { rows: [customer] } = await client.query("SELECT email FROM customers WHERE id = $1", [session.customer_id]);
            if (customer?.email) buyerEmail = customer.email;
          }
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(buyerEmail)) return fail("A valid email address is required for the test payment receipt.");
          try {
            const bought = await purchaseGiftCardWithTestPayment(client, store.orgId, store.storeId, provider, {
              amountMinor,
              currency: purchaseCurrency,
              buyerCustomerId,
              buyer: { email: buyerEmail },
            });
            return { status: 200, html: renderGiftCardsPage({ ...ctx, currency, giftCard: bought.giftCard, code: bought.code, order: bought.order }) };
          } catch (err) {
            return fail(err.message);
          }
        }
        if (url.pathname === "/gift-cards/lookup" && req.method === "POST") {
          const form = await readFormBody(req);
          const code = (form.get("code") ?? "").trim();
          try {
            const lookup = await lookupGiftCardForPage(client, store.orgId, code);
            return { status: 200, html: renderGiftCardsPage({ ...ctx, currency, lookup }) };
          } catch (err) {
            return { status: 200, html: renderGiftCardsPage({ ...ctx, currency, error: err.code === "gift_card_not_found" ? "No gift card matches this code." : err.message }) };
          }
        }
        // --- Wave 0063: visual search (PNG upload, no ML) ---
        if (url.pathname === "/visual-search" && req.method === "GET") {
          return { status: 200, html: renderVisualSearchPage({ ...ctx, currency }) };
        }
        if (url.pathname === "/visual-search" && req.method === "POST") {
          if (preview) return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          let upload;
          try {
            upload = await readMultipartUpload(req);
          } catch (err) {
            return { status: 200, html: renderVisualSearchPage({ ...ctx, currency, error: err.message }) };
          }
          if (!upload.file || !upload.file.bytes || upload.file.bytes.length === 0) {
            return { status: 200, html: renderVisualSearchPage({ ...ctx, currency, error: "Choose a PNG image to search with." }) };
          }
          try {
            const results = await runVisualSearchForPage(client, store.orgId, store.storeId, upload.file.bytes, { limit: 10 });
            return { status: 200, html: renderVisualSearchPage({ ...ctx, currency, results }) };
          } catch (err) {
            const message =
              err.code === "visual_search_unsupported_format"
                ? "Upload a PNG image — JPEG and other formats are not supported."
                : err.code === "visual_search_too_large"
                  ? "That image is too large — up to 10 MB and 4000px per side."
                  : err.message;
            return { status: 200, html: renderVisualSearchPage({ ...ctx, currency, error: message }) };
          }
        }
        // --- Wave 0063: abandoned-cart recovery (owner only) ---
        if (url.pathname === "/cart/recover" && req.method === "GET") {
          if (preview) return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session || session.store_id !== store.storeId) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const cartId = url.searchParams.get("cart_id") ?? "";
          const recovered = await resolveAbandonedCart(client, store.storeId, cartId, session.customer_id);
          if (!recovered) return { status: 404, html: renderNotFound({ ...ctx, message: "That cart does not exist, is not abandoned, or does not belong to your account." }) };
          return { redirect: "/cart", setCookie: [cartCookie(recovered.token)] };
        }
        if (url.pathname === "/brands" && req.method === "GET") {
          const { rows: brands } = await client.query(
            `SELECT b.id, b.slug, b.name, COUNT(DISTINCT p.id) FILTER (WHERE p.status = 'active')::int AS product_count
               FROM brands b LEFT JOIN products p ON p.brand_id = b.id AND p.store_id = $1
              WHERE b.org_id = $2 GROUP BY b.id ORDER BY b.name ASC`,
            [store.storeId, store.orgId],
          );
          return { status: 200, html: renderBrandsPage({ ...ctx, brands }) };
        }
        if (url.pathname === "/reviews" && req.method === "GET") {
          const reviews = await listStoreReviews(client, store.storeId, { limit: 50 });
          return { status: 200, html: renderReviewsPage({ ...ctx, reviews }) };
        }
        const policyMatch = /^\/policies\/([^/]+)$/.exec(url.pathname);
        if (policyMatch && req.method === "GET") {
          const kind = policyMatch[1];
          // Only the four real kinds, only when published — anything
          // else is a 404, never a draft shown early.
          if (!["privacy", "returns", "shipping", "terms"].includes(kind)) {
            return { status: 404, html: renderNotFound({ ...ctx, message: "This policy does not exist." }) };
          }
          const { rows: [policy] } = await client.query(
            "SELECT kind, body, facts FROM store_policies WHERE store_id = $1 AND kind = $2 AND status = 'published'",
            [store.storeId, kind],
          );
          if (!policy) return { status: 404, html: renderNotFound({ ...ctx, message: "This policy is not published yet." }) };
          return { status: 200, html: renderPolicyPage({ ...ctx, kind, policy }) };
        }
        // --- Newsletter signup (a3): the address is stored durably
        // as an inbox signup (provider 'newsletter', idempotent by
        // email) — and nothing is sent, because no mail provider is
        // connected. A bad email is refused, not stored.
        if (url.pathname === "/newsletter" && req.method === "POST") {
          const form = await readFormBody(req);
          const email = (form.get("email") ?? "").trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 320) {
            return { status: 400, html: shell({ title: `Newsletter — ${ctx.store.name}`, brand: ctx.store.name, tokens: ctx.tokens, nav: ctx.nav, legal: ctx.legal, chrome: ctx.chrome, body: `<h1>Newsletter</h1><p class="muted">That email address does not look right — check it and try again.</p><p><a href="/">Back home</a></p>` }) };
          }
          await client.query(
            `INSERT INTO inbox_messages (org_id, provider, message_id, event_type, payload)
             VALUES ($1, 'newsletter', $2, 'newsletter_signup', $3::jsonb)
             ON CONFLICT (org_id, provider, message_id) DO NOTHING`,
            [store.orgId, createHash("sha256").update(`${store.storeId}:${email}`).digest("hex"), JSON.stringify({ email, store_id: store.storeId })],
          );
          return { status: 200, html: shell({ title: `Newsletter — ${ctx.store.name}`, brand: ctx.store.name, tokens: ctx.tokens, nav: ctx.nav, legal: ctx.legal, chrome: ctx.chrome, body: `<h1>Thank you</h1><p>Your newsletter signup is recorded. No email will be sent until this store connects a mail provider.</p><p><a href="/">Back home</a></p>` }) };
        }
        // --- Test-PSP payment step (d) ---
        const payMatch = /^\/orders\/([^/]+)\/pay$/.exec(url.pathname);
        if (payMatch && (req.method === "GET" || req.method === "POST")) {
          let confirmation = await getOrderConfirmation(client, store.storeId, hashCartToken(cookies.cart_token ?? ""), payMatch[1]);
          if (!confirmation) {
            // Wave 0063 Gap #2: an engine-created replacement order
            // (size exchange) has a synthetic cart token the
            // customer never held, so the cart-token gate can never
            // pass for it. A signed-in customer may still pay their
            // OWN order (customer_id match, store-scoped) — an
            // anonymous visitor still gets 404.
            const session = await resolveCustomerSession(client, cookies.customer_token);
            if (session && session.store_id === store.storeId) {
              const owned = await getAccountOrder(client, store.storeId, session.customer_id, payMatch[1]);
              if (owned) confirmation = { order: owned.order };
            }
          }
          if (!confirmation) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          const payment = await getPaymentState(client, confirmation.order.id);
          if (req.method === "GET") {
            return { status: 200, html: renderPaymentPage({ ...ctx, order: confirmation.order, payment }) };
          }
          const form = await readFormBody(req);
          const outcome = form.get("outcome") === "fail" ? "fail" : "pay";
          let provider;
          try {
            provider = getTestProvider();
          } catch (err) {
            return { status: 200, html: renderPaymentPage({ ...ctx, order: confirmation.order, payment, error: err.message }) };
          }
          const { rows: [customer] } = await client.query(
            "SELECT email, name FROM customers WHERE id = (SELECT customer_id FROM merchant_orders WHERE id = $1)",
            [confirmation.order.id],
          );
          try {
            const result = await payForOrder(client, store.orgId, provider, {
              orderId: confirmation.order.id,
              buyer: { email: customer.email, name: customer.name ?? undefined },
              outcome,
            });
            if (result.paymentStatus === "failed") {
              const refreshed = await getPaymentState(client, confirmation.order.id);
              return { status: 200, html: renderPaymentPage({ ...ctx, order: confirmation.order, payment: refreshed }) };
            }
            return { redirect: `/orders/${confirmation.order.id}` };
          } catch (err) {
            const refreshed = await getPaymentState(client, confirmation.order.id);
            return { status: 200, html: renderPaymentPage({ ...ctx, order: confirmation.order, payment: refreshed, error: err.message }) };
          }
        }
        // ---- account ----
        if (url.pathname === "/account" && req.method === "GET") {
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const detail = await getAccountDetail(client, store.orgId, store.storeId, session.customer_id);
          if (!detail) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          // Wave 0063: loyalty balance + tier + ledger, gift cards,
          // store credit, referrals. Best-effort — the account still
          // renders when loyalty data cannot load.
          let loyaltyHtml = "";
          try {
            loyaltyHtml = renderAccountLoyaltySection(await getAccountLoyalty(client, store.orgId, store.storeId, session.customer_id));
          } catch { loyaltyHtml = ""; }
          return { status: 200, html: renderAccountPage({ ...ctx, ...detail, loyaltyHtml }) };
        }
        // ---- customer returns (Wave 0062) ----
        if (url.pathname === "/returns" && req.method === "GET") {
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          return customerReturnsPage(client, store.storeId, session.customer_id);
        }
        if (url.pathname === "/account/sign-out" && req.method === "POST") {
          await readFormBody(req);
          await endCustomerSession(client, cookies.customer_token);
          return { redirect: "/account", setCookie: ["customer_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"] };
        }
        const accountOrderMatch = /^\/account\/orders\/([^/]+)$/.exec(url.pathname);
        if (accountOrderMatch && req.method === "GET") {
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const detail = await getAccountOrder(client, store.storeId, session.customer_id, accountOrderMatch[1]);
          if (!detail) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          // Wave 0063: size exchanges for this order + the exchange
          // form when an approved/received size_fit return exists.
          let exchangesHtml = "";
          try {
            const exchanges = await listSizeExchangesForOrder(client, store.orgId, store.storeId, accountOrderMatch[1]);
            const { rows: retOpts } = await client.query(
              `SELECT rr.id AS return_request_id, rr.rma_number, rr.status,
                      mol.variant_id AS from_variant_id, p.id AS product_id, p.name AS product_name,
                      vs.size AS from_size
                 FROM return_requests rr
                 JOIN merchant_order_lines mol ON mol.order_id = rr.order_id
                 JOIN product_variants v ON v.id = mol.variant_id
                 JOIN products p ON p.id = v.product_id
                 LEFT JOIN (
                   SELECT vov.variant_id, MAX(pov.value) AS size
                     FROM variant_option_values vov
                     JOIN product_option_values pov ON pov.id = vov.option_value_id
                     JOIN product_options po ON po.id = pov.option_id AND lower(po.name) = 'size'
                    GROUP BY vov.variant_id
                 ) vs ON vs.variant_id = v.id
                WHERE rr.order_id = $1 AND rr.status IN ('approved', 'received')
                  AND (rr.reason_key = 'size_fit' OR EXISTS (
                    SELECT 1 FROM return_request_lines rrl
                     WHERE rrl.return_request_id = rr.id AND rrl.reason_key = 'size_fit'))
                ORDER BY rr.created_at DESC`,
              [accountOrderMatch[1]],
            );
            const returnOptions = retOpts.map((r) => ({
              returnRequestId: r.return_request_id,
              rmaNumber: r.rma_number,
              status: r.status,
              fromVariantId: r.from_variant_id,
              productId: r.product_id,
              productName: r.product_name,
              fromSize: r.from_size,
              orderId: accountOrderMatch[1],
            }));
            const productSizes = returnOptions.length > 0
              ? (await getProductVariantSizes(client, returnOptions[0].productId)).filter((v) => v.size !== null)
              : [];
            exchangesHtml = renderAccountExchangesSection(exchanges, { returnOptions, productSizes });
          } catch { exchangesHtml = ""; }
          return { status: 200, html: renderAccountOrderPage({ ...ctx, ...detail, exchangesHtml }) };
        }
        // Wave 0063: request a size exchange from an approved/received size_fit return.
        const sizeExchangeMatch = /^\/account\/orders\/([^/]+)\/size-exchanges$/.exec(url.pathname);
        if (sizeExchangeMatch && req.method === "POST") {
          if (preview) return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          const form = await readFormBody(req);
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const detail = await getAccountOrder(client, store.storeId, session.customer_id, sizeExchangeMatch[1]);
          if (!detail) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          try {
            await requestSizeExchangeForAccount(client, store.orgId, store.storeId, session.customer_id, {
              returnRequestId: (form.get("return_request_id") ?? "").trim(),
              productId: (form.get("product_id") ?? "").trim(),
              fromVariantId: (form.get("from_variant_id") ?? "").trim(),
              toVariantId: (form.get("to_variant_id") ?? "").trim() || null,
            });
          } catch (err) {
            return { status: 400, html: renderAccountOrderPage({ ...ctx, ...detail, error: err.message }) };
          }
          return { redirect: `/account/orders/${sizeExchangeMatch[1]}` };
        }
        // The invoice is issued on first view (idempotent: one invoice
        // per order, the number never changes) and rendered as a
        // standalone printable document.
        const accountInvoiceMatch = /^\/account\/orders\/([^/]+)\/invoice$/.exec(url.pathname);
        if (accountInvoiceMatch && req.method === "GET") {
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const detail = await getAccountOrder(client, store.storeId, session.customer_id, accountInvoiceMatch[1]);
          if (!detail) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          const invoice = await getOrCreateInvoice(client, store.orgId, store.storeId, detail.order.id);
          if (!invoice) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          const full = await getInvoiceDetail(client, invoice.id);
          return { status: 200, html: renderInvoiceHtml(full) };
        }
        const returnMatch = /^\/account\/orders\/([^/]+)\/returns$/.exec(url.pathname);
        if (returnMatch && req.method === "POST") {
          const form = await readFormBody(req);
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const detail = await getAccountOrder(client, store.storeId, session.customer_id, returnMatch[1]);
          if (!detail) return { status: 404, html: renderNotFound({ ...ctx, message: "This order does not exist." }) };
          try {
            await requestReturn(client, store.storeId, session.customer_id, returnMatch[1], form.get("reason"));
          } catch (err) {
            return { status: 400, html: renderAccountOrderPage({ ...ctx, ...detail, error: err.message }) };
          }
          return { redirect: `/account/orders/${returnMatch[1]}` };
        }
        if (url.pathname === "/account/addresses" && req.method === "POST") {
          const form = await readFormBody(req);
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          const validation = validateAddressForm(form);
          const detail = await getAccountDetail(client, store.orgId, store.storeId, session.customer_id);
          if (!validation.ok) {
            return { status: 400, html: renderAccountPage({ ...ctx, ...detail, values: validation.values, errors: validation.errors }) };
          }
          await addAddress(client, session.customer_id, validation.values);
          return { redirect: "/account" };
        }
        const defaultMatch = /^\/account\/addresses\/([^/]+)\/default$/.exec(url.pathname);
        if (defaultMatch && req.method === "POST") {
          await readFormBody(req);
          const session = await resolveCustomerSession(client, cookies.customer_token);
          if (!session) return { status: 200, html: renderAccountSignInPage({ ...ctx }) };
          try {
            await setDefaultAddress(client, session.customer_id, defaultMatch[1]);
          } catch (err) {
            const detail = await getAccountDetail(client, store.orgId, store.storeId, session.customer_id);
            return { status: 400, html: renderAccountPage({ ...ctx, ...detail, errors: [err.message] }) };
          }
          return { redirect: "/account" };
        }

        // ---- legal / contact ----
        if (url.pathname === "/contact" && req.method === "GET") {
          const page = await getPublishedPage(client, store.storeId, "contact");
          return { status: 200, html: renderContactPage({ ...ctx, page, contactFormOff: ctx.flags?.["contact-form"] === false, values: { name: "", email: "", message: "" }, errors: [], sent: false }) };
        }
        if (url.pathname === "/contact" && req.method === "POST") {
          if (ctx.flags?.["contact-form"] === false) {
            return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
          }
          const form = await readFormBody(req);
          const page = await getPublishedPage(client, store.storeId, "contact");
          const validation = validateContactForm(form);
          if (!validation.ok) {
            return { status: 400, html: renderContactPage({ ...ctx, page, values: validation.values, errors: validation.errors, sent: false }) };
          }
          await submitContact(client, store.orgId, validation.values, randomUUID());
          await recordEventSafe(client, store.orgId, { type: "support_contacted", sourceEventId: `contact:${randomUUID()}`, occurredAt: new Date(), payload: { channel: "contact_form" } });
          return { status: 200, html: renderContactPage({ ...ctx, page, values: validation.values, errors: [], sent: true }) };
        }
        return { status: 404, html: renderNotFound({ ...ctx, message: "This page does not exist." }) };
      }, traceId);
      if (result.redirect) {
        sendRedirect(res, result.redirect, traceId, result.setCookie, result.status ?? 303);
      } else {
        // Cache: public GETs of public pages are cacheable for 60s;
        // transactional, preview and error responses are not. The
        // sitemap/robots result carries its own cache + content type.
        // Wave 0066: when the org's CDN config is enabled, the
        // max-age comes from it (pages/media/feeds classes by
        // path); otherwise the rule above is unchanged. Public
        // responses also carry an ETag and honour If-None-Match.
        let cache = result.cache ?? "private";
        const personalized = Boolean(cookies.cart_token || cookies.customer_token);
        if (!result.cache && req.method === "GET" && result.status === 200 && !preview && !personalized) {
          const transactional = ["/cart", "/checkout", "/orders", "/account"].some(
            (p) => url.pathname === p || url.pathname.startsWith(p + "/"),
          );
          if (!transactional) cache = "public-60";
        }
        const cacheSeconds = cache === "private" ? null : cdnCacheSeconds(cdnConfig, url.pathname);
        sendBody(res, result.status, result.html ?? result.body ?? "", traceId, { contentType: result.contentType, cache, cacheSeconds, ifNoneMatch: req.headers["if-none-match"] });
      }
    } catch (err) {
      console.error(err);
      const payload = "<!doctype html><title>Error</title><h1>Something went wrong</h1>";
      res.writeHead(500, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(payload), "x-trace-id": traceId });
      res.end(payload);
    }
  });
  return {
    server,
    listen: (port) =>
      new Promise((resolveListen) => server.listen(port, () => resolveListen(server.address().port))),
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}
