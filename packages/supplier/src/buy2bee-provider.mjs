// @botsteam-commerce/supplier — Buy2Bee adapter (luxury fashion dropshipping).
//
// LUXURY ONLY — Buy2Bee sells designer/luxury fashion only (clothing,
// accessories, shoes, handbags, kids'). It is NOT a general supplier:
// do not present it as one. Reported brands (third-party directories,
// not Buy2Bee itself): Hugo Boss, Michael Kors, Emporio Armani,
// Salvatore Ferragamo, Calvin Klein. Warehouses in Milan, Italy and
// Los Angeles, USA. Reported fulfilment 24-48 hours; US shipping
// 3-6 business days (EU slower). Returns: directories report a
// 21-day window in one source and "send back within 30 days" in
// another — the window is UNVERIFIED, never asserted here.
//
// PRICING (third-party reports only — no public pricing page was
// found on buy2bee.com, and a fetch of the site returned 404 for
// /en/ on 2026-11-10): Dropshipping API ~$199/month, Shopify module
// ~$249/month (ecompath / leelinesourcing directory entries). The
// current Shopify app "Buy2bee Sync" (developer Zeron Srl, launched
// 2024-12-04) lists at $89/month with a free trial (Shopify App
// Store, 1.0/5 from 1 review). Treat every price as reported, not
// verified. Live verification needs the owner's paid Buy2Bee plan +
// API access (Harshal's decision; do NOT sign up for anything).
//
// ⚠️ NO PUBLIC API DOCUMENTATION EXISTS — READ THIS FIRST.
// Searched 2026-11-10 (web search + site search): Buy2Bee publishes
// NO public API reference — no endpoint list, no base URL, no auth
// scheme, no sandbox, no rate limits. The API is a paid plan whose
// documentation is issued to paying accounts only. Every path, the
// host, and the auth scheme in this file are therefore PROVISIONAL:
// a standard REST shape (GET /api/v1/products, POST /api/v1/orders,
// Bearer API key) chosen so the adapter follows the CJ/Banggood
// framework contract and can be mock-verified, and so the REAL
// account-issued docs can correct it in one place (baseUrl +
// endpoint map below) at live verification. NOTHING about the
// transport is verified: do NOT call any of these paths live until
// the owner supplies the account-issued API documentation and the
// paths are corrected and re-verified against a real account.
//   - Base URL default https://api.buy2bee.com is PROVISIONAL
//     (unverified — no public source confirms this host). Override
//     it via options.baseUrl with the host from the account docs.
//   - Auth `Authorization: Bearer <apiKey>` is PROVISIONAL
//     (unverified — the account docs may use a different scheme).
//   - There is NO documented sandbox and NO documented test host.
//     createOrder therefore goes ONLY to an explicitly supplied
//     sandboxBaseUrl (options.sandboxBaseUrl, from the account
//     docs once the owner verifies a sandbox exists). Without one,
//     createOrder throws supplier_buy2bee_create_order_unverified
//     (CONTRACT_ONLY) — there is NO live order path in this
//     adapter, ever.
//   - Rate limits are UNPUBLISHED. The client throttles to 500 ms
//     by default (throttleMs, injectable — tests pass 0).
//   - NO MCP EXISTS for Buy2Bee (searched 2026-11-10: no official
//     or community MCP for seller ops) — this adapter talks
//     directly to the API, exactly like CJ. Do NOT fork, deploy or
//     depend on any third-party MCP server for Buy2Bee.
//
// WHAT HAS NO API (no public material documents these — named
// errors, never faked):
//   - getBalance: no wallet/balance endpoint is documented anywhere
//     -> supplier_balance_unsupported.
//   - payOrder: no payment endpoint is documented anywhere (payment
//     options reported for the website are PayPal / credit card)
//     -> supplier_payment_unsupported.
//   - cancelOrder: no cancel endpoint is documented anywhere
//     -> supplier_cancel_unsupported.
//   - openDispute: no dispute/returns endpoint is documented
//     anywhere -> supplier_dispute_unsupported.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With no apiKey the factory throws
// supplier_adapter_not_configured — never a fake adapter.
//
// MONEY: integer minor units only. Prices are USD decimals;
// conversion uses DECIMAL-STRING parsing (never float math on
// money). A variant with no price is SKIPPED and recorded in
// adapter.skippedVariants — never priced 0, never guessed.
// Unknowns stay unknown (null + named reason), never zero.
//
// SOURCES (all read 2026-11-10):
//   https://apps.shopify.com/buy2bee-sync (Buy2bee Sync, $89/mo, Zeron Srl)
//   https://www.ecompath.com/articles/best-dropship-suppliers (API $199/mo, Shopify $249/mo, 21-day returns, fulfil 24-48h)
//   https://leelinesourcing.com/us-dropshipping-suppliers/ (API $199/mo, Shopify $249/mo, Los Angeles)
//   https://www.spocket.co/blogs/dropshipping-suppliers-usa (warehouses Milan + US, 3-7 working days US)
//   https://mywifequitherjob.com/clothing-dropshipper/ (Milan + Los Angeles, brands, Shopify-only sync)
//   https://branvas.com/blogs/news/brandsgateway-alternatives (Milan + Los Angeles, flat DDP shipping reported $8.99 — NOT hardcoded here)

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

// PROVISIONAL — see the header. No public source confirms this host.
export const BUY2BEE_BASE_URL = "https://api.buy2bee.com";

// PROVISIONAL endpoint map — every path is unverified (no public
// Buy2Bee API docs exist). Correct against the account-issued docs
// at live verification; the mock tests pin these exact paths only
// so a correction is a one-place change, not a silent drift.
export const BUY2BEE_ENDPOINTS = {
  categories: "/api/v1/categories",
  products: "/api/v1/products",
  product: (id) => `/api/v1/products/${encodeURIComponent(id)}`,
  variants: (id) => `/api/v1/products/${encodeURIComponent(id)}/variants`,
  stock: (id) => `/api/v1/products/${encodeURIComponent(id)}/stock`,
  shippingRates: "/api/v1/shipping/rates",
  orders: "/api/v1/orders",
  order: (id) => `/api/v1/orders/${encodeURIComponent(id)}`,
  tracking: (id) => `/api/v1/orders/${encodeURIComponent(id)}/tracking`,
};

// Buy2Bee USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor / banggoodUsdToMinor: "12.34" -> 1234, "7.255" ->
// 726 (half-up on the third decimal), 6.2 -> 620. Returns null
// when the value carries no price at all.
export function buy2beeUsdToMinor(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  const negative = text.startsWith("-");
  const digits = negative ? text.slice(1) : text;
  const [intPart, fracPart = ""] = digits.split(".");
  const frac2 = (fracPart + "00").slice(0, 2);
  let minor = BigInt(intPart || "0") * 100n + BigInt(frac2);
  // Round half-up on the third decimal place when present.
  if (fracPart.length > 2 && fracPart[2] >= "5") minor += 1n;
  const result = Number(minor);
  return negative ? -result : result;
}

function parseDays(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Math.max(1, Math.trunc(value));
  const match = String(value).match(/\d+/);
  return match ? Math.max(1, parseInt(match[0], 10)) : null;
}

function parseStock(stock) {
  if (stock === null || stock === undefined || stock === "") return null;
  const n = parseInt(String(stock).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Variant identity: Buy2Bee variants are size options of one
// product, so the providerVariantId carries product + variant,
// pipe-separated.
export function buy2beeVariantId(productId, variantId) {
  return `${productId}|${variantId}`;
}

export function parseBuy2beeVariantId(providerVariantId) {
  const [productId, variantId] = String(providerVariantId ?? "").split("|");
  if (!productId || !variantId) return null;
  return { productId, variantId };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createBuy2beeSupplierAdapter(options = {}) {
  const {
    apiKey = null,
    baseUrl = BUY2BEE_BASE_URL,
    // No documented sandbox exists. createOrder goes ONLY to a
    // sandbox host the owner supplies from the account-issued API
    // docs once one is verified; without it createOrder refuses
    // (CONTRACT_ONLY). Never defaults to the production host.
    sandboxBaseUrl = null,
    fetchImpl = globalThis.fetch,
    throttleMs = 500,
  } = options;

  if (!apiKey) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Buy2Bee adapter needs an apiKey passed via options — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "Buy2Bee adapter needs a fetch implementation");
  }

  let lastRequestAt = 0;
  const orders = new Map(); // providerOrderId -> order result
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId
  const adapter = { providerCode: "buy2bee", sandboxOnly: true, skippedVariants: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  // One Buy2Bee call. Auth is PROVISIONAL (Bearer apiKey — see
  // header). Accepts both a `{ success: true, data }` envelope and
  // a bare payload. A non-2xx status or an error payload throws
  // supplier_buy2bee_error; a transport failure throws
  // supplier_buy2bee_unreachable.
  async function b2bRequest(host, path, { method = "GET", query = {}, body = null } = {}) {
    await throttle();
    const url = `${host}${path}${Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : ""}`;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          // PROVISIONAL auth scheme (unverified — see header).
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_buy2bee_unreachable", `Buy2Bee request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.status < 200 || response.status >= 300) {
      const message = payload?.error?.message ?? payload?.message ?? payload?.error ?? `HTTP ${response.status}`;
      throw supplierError("supplier_buy2bee_error", `Buy2Bee ${method} ${path} failed (HTTP ${response.status}): ${message}`);
    }
    if (payload && payload.success === false) {
      const message = payload?.error?.message ?? payload?.message ?? payload?.error ?? "request failed";
      throw supplierError("supplier_buy2bee_error", `Buy2Bee ${method} ${path} failed: ${message}`);
    }
    return payload?.data ?? payload;
  }

  function b2bError(code, message) {
    return supplierError(code, message);
  }

  async function getProductPayload(providerProductId) {
    const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.product(providerProductId));
    if (!data || (!data.title && !data.name)) {
      throw b2bError("supplier_product_not_found", `no such Buy2Bee product: ${providerProductId}`);
    }
    return data;
  }

  async function getStockRows(providerProductId) {
    const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.stock(providerProductId));
    if (Array.isArray(data)) return data;
    return data?.stock ?? data?.variants ?? [];
  }

  function currencyOf(data) {
    const currency = data?.currency ?? "USD";
    return /^[A-Z]{3}$/.test(String(currency)) ? String(currency) : "USD";
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.categories, { query: { page: "1", limit: "1" } });
    return { ok: true, provider: "buy2bee", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", categoryId = null, page = 1, size = 20 } = {}) => {
    const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.products, {
      query: {
        ...(query ? { search: query } : {}),
        ...(categoryId ? { category: String(categoryId) } : {}),
        page: String(page),
        limit: String(Math.min(100, Math.max(1, size))),
      },
    });
    const list = Array.isArray(data) ? data : data?.products ?? [];
    const total = Array.isArray(data) ? list.length : (data?.total ?? list.length);
    const products = list.slice(0, Math.min(100, Math.max(1, size))).map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.id ?? p.product_id),
        title: p.title ?? p.name ?? String(p.id ?? p.product_id),
        status: p.status === "inactive" ? "inactive" : "active",
      }),
    );
    return { products, total };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const data = await getProductPayload(providerProductId);
    return supplierProductSchema.parse({
      providerProductId: String(providerProductId),
      title: data.title ?? data.name,
      status: data.status === "inactive" ? "inactive" : "active",
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.variants(providerProductId));
    const list = Array.isArray(data) ? data : data?.variants ?? [];
    adapter.skippedVariants = [];
    const variants = [];
    for (const v of list) {
      const variantId = v.id ?? v.variant_id;
      if (!variantId) {
        adapter.skippedVariants.push({ providerVariantId: `${providerProductId}|?`, reason: "buy2bee_variant_no_id" });
        continue;
      }
      const vid = buy2beeVariantId(providerProductId, String(variantId));
      // The provisional shape prices variants as USD decimals;
      // conversion is decimal-string parsing, never float math.
      const resolvedPrice = v.price === undefined || v.price === null ? null : buy2beeUsdToMinor(v.price);
      if (resolvedPrice === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "buy2bee_variant_no_price" });
        continue;
      }
      if (resolvedPrice < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "buy2bee_variant_negative_price" });
        continue;
      }
      const stock = parseStock(v.stock ?? v.quantity ?? v.available);
      if (stock === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "buy2bee_variant_stock_unknown" });
        continue;
      }
      variants.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: String(providerProductId),
          sku: v.sku ?? String(variantId),
          priceMinor: resolvedPrice,
          currency: currencyOf(v),
          stock,
        }),
      );
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseBuy2beeVariantId(providerVariantId);
      if (!parsed) {
        throw b2bError("supplier_buy2bee_error", `cannot parse Buy2Bee variant id ${providerVariantId} (expected product|variant)`);
      }
      const rows = await getStockRows(parsed.productId);
      const found = rows.find((r) => String(r.id ?? r.variant_id) === String(parsed.variantId));
      const stock = found ? parseStock(found.stock ?? found.quantity ?? found.available) : null;
      if (stock === null) {
        throw b2bError(
          "supplier_buy2bee_error",
          `Buy2Bee stock for variant ${providerVariantId} is unknown (no matching variant row) — unknown, never guessed`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: stock > 0,
          stock,
          // Buy2Bee ships from Milan (IT) or Los Angeles (US); the
          // stock row does not name a warehouse in the provisional
          // shape, so the origin is the supplier, never guessed.
          shipsFrom: found.warehouse ?? found.ships_from ?? "buy2bee",
        }),
      );
    }
    return results;
  };

  adapter.quoteFreight = async ({ destinationCountry, lines = [] } = {}) => {
    const quotes = [];
    for (const { providerVariantId, quantity } of lines) {
      const parsed = parseBuy2beeVariantId(providerVariantId);
      if (!parsed) {
        throw b2bError("supplier_buy2bee_error", `cannot parse Buy2Bee variant id ${providerVariantId} (expected product|variant)`);
      }
      const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.shippingRates, {
        query: {
          country: destinationCountry,
          product_id: parsed.productId,
          variant_id: parsed.variantId,
          quantity: String(quantity ?? 1),
        },
      });
      const rates = Array.isArray(data) ? data : data?.rates ?? [];
      for (const rate of rates) {
        const costMinor = buy2beeUsdToMinor(rate.cost ?? rate.price ?? rate.shipping_cost);
        const days = parseDays(rate.days ?? rate.delivery_days ?? rate.estimated_days);
        if (costMinor === null || days === null) continue; // unpriced / undated option: skipped, never zero
        quotes.push(
          supplierFreightQuoteSchema.parse({
            service: rate.service ?? rate.name ?? "standard",
            costMinor,
            currency: currencyOf(rate),
            days,
          }),
        );
      }
    }
    if (quotes.length === 0) {
      throw b2bError("supplier_freight_unavailable", `Buy2Bee returned no priced freight option for ${destinationCountry}`);
    }
    return quotes;
  };

  // ---- balance: NO balance endpoint is documented anywhere -------
  adapter.getBalance = async () => {
    throw b2bError(
      "supplier_balance_unsupported",
      "Buy2Bee documents no wallet/balance endpoint in any public material — balance is unknown, never faked",
    );
  };

  // ---- orders: SANDBOX HOST ONLY, and only if one was supplied ---
  adapter.createOrder = async ({
    idempotencyKey,
    lines = [],
    destinationCountry,
    currency = "USD",
    shippingCountry,
    shippingProvince,
    shippingCity,
    shippingCustomerName,
    shippingAddress,
    shippingAddress2,
    shippingPostcode,
    shippingTelephone,
  } = {}) => {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw b2bError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    // No documented sandbox exists for Buy2Bee. Until the owner
    // verifies one from the account-issued API docs and supplies
    // its host as sandboxBaseUrl, ordering is CONTRACT_ONLY and
    // refuses here — there is no live order path in this adapter.
    if (!sandboxBaseUrl) {
      throw b2bError(
        "supplier_buy2bee_create_order_unverified",
        "Buy2Bee has no documented sandbox and no sandbox host has been supplied (sandboxBaseUrl) — createOrder is CONTRACT_ONLY until the owner verifies a sandbox from the account-issued API docs; no live order is ever placed by this adapter",
      );
    }
    for (const [field, value] of [
      ["shippingProvince", shippingProvince],
      ["shippingCity", shippingCity],
      ["shippingCustomerName", shippingCustomerName],
      ["shippingAddress", shippingAddress],
      ["shippingPostcode", shippingPostcode],
      ["shippingTelephone", shippingTelephone],
    ]) {
      if (!value) {
        throw b2bError("supplier_order_field_missing", `createOrder needs ${field} for a Buy2Bee order (never guessed)`);
      }
    }
    if (currency !== "USD") {
      throw b2bError("supplier_order_field_missing", `Buy2Bee orders price in USD, got currency ${currency}`);
    }
    // Stock-check every line first: an out-of-stock line refuses
    // the order before any Buy2Bee order is placed.
    const orderLines = [];
    for (const line of lines) {
      const parsed = parseBuy2beeVariantId(line.providerVariantId);
      if (!parsed) {
        throw b2bError("supplier_buy2bee_error", `cannot parse Buy2Bee variant id ${line.providerVariantId} (expected product|variant)`);
      }
      const availability = await adapter.getAvailability({ variants: [{ providerVariantId: line.providerVariantId }], destinationCountry });
      if (availability[0].stock < line.quantity) {
        throw b2bError(
          "supplier_out_of_stock",
          `Buy2Bee variant ${line.providerVariantId} has ${availability[0].stock} in stock, ${line.quantity} requested`,
        );
      }
      orderLines.push({ product_id: parsed.productId, variant_id: parsed.variantId, quantity: line.quantity });
    }
    let data;
    try {
      data = await b2bRequest(sandboxBaseUrl, BUY2BEE_ENDPOINTS.orders, {
        method: "POST",
        body: {
          client_reference: idempotencyKey,
          currency: "USD",
          shipping: {
            name: shippingCustomerName,
            country: destinationCountry ?? shippingCountry,
            province: shippingProvince,
            city: shippingCity,
            address: shippingAddress,
            ...(shippingAddress2 ? { address2: shippingAddress2 } : {}),
            postcode: shippingPostcode,
            telephone: shippingTelephone,
          },
          lines: orderLines,
        },
      });
    } catch (err) {
      // A failure after the request was sent may still have
      // placed the order: the effect is UNKNOWN, never FAILED.
      // Reconcile via getOrderStatus before any retry.
      if (err.code === "supplier_buy2bee_unreachable") {
        throw b2bError("supplier_order_unknown_effect", `Buy2Bee order outcome unknown (${err.message}) — reconcile via getOrderStatus before retrying`);
      }
      throw err;
    }
    const orderId = data?.id ?? data?.order_id ?? null;
    if (!orderId) {
      throw b2bError("supplier_buy2bee_error", "Buy2Bee order call returned no order id");
    }
    const result = {
      providerOrderId: String(orderId),
      externalNumber: String(idempotencyKey),
      effect: "created",
      status: data?.status ?? "created", // sandbox order, never a live charge
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // Payment has NO documented API: website payment options are
  // reported as PayPal / credit card. Never faked.
  adapter.payOrder = async () => {
    throw b2bError(
      "supplier_payment_unsupported",
      "Buy2Bee documents no payment endpoint in any public material — payOrder is unsupported, never faked (payment is an account/website step until the account-issued API docs prove otherwise)",
    );
  };

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.order(providerOrderId));
    if (!data) {
      throw b2bError("supplier_order_not_found", `no such Buy2Bee order: ${providerOrderId}`);
    }
    return { providerOrderId, status: String(data.status ?? "unknown") };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const data = await b2bRequest(baseUrl, BUY2BEE_ENDPOINTS.tracking(providerOrderId));
    const events = Array.isArray(data) ? data : data?.events ?? data?.tracking_events ?? [];
    const trackingNumber = Array.isArray(data) ? null : (data?.tracking_number ?? data?.trackingNumber ?? null);
    return events.map((e) => ({
      event: e.event ?? e.status ?? "tracking_update",
      at: e.at ?? e.time ?? e.date ?? null,
      providerOrderId,
      trackingNumber,
      carrier: e.carrier ?? null,
      trackingUrl: e.tracking_url ?? e.trackingUrl ?? null,
    }));
  };

  // No cancel-order endpoint is documented anywhere.
  adapter.cancelOrder = async () => {
    throw b2bError(
      "supplier_cancel_unsupported",
      "Buy2Bee documents no cancel-order endpoint in any public material — cancel is unsupported, never faked",
    );
  };

  // No dispute/returns endpoint is documented anywhere.
  adapter.openDispute = async () => {
    throw b2bError(
      "supplier_dispute_unsupported",
      "Buy2Bee documents no dispute/returns endpoint in any public material — dispute is unsupported, never faked",
    );
  };

  return adapter;
}
