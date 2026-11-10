// @botsteam-commerce/supplier — TopDawg adapter.
//
// Built against the OFFICIAL TopDawg pages at topdawg.com, read in
// full and verified 2026-11-10. TopDawg is a US-only wholesale
// dropshipping platform (Fort Lauderdale, FL; founded 2004;
// 500,000+ products from 3,000+ US suppliers; 12 departments;
// ships from US warehouses, typically 2-5 days, via USPS/UPS/
// FedEx). Official sources used:
//   https://topdawg.com/dropshipping/companies-platform/retailers/faq
//   https://topdawg.com/dropshipping/companies-platform/custom-integration-api-csv
//   https://topdawg.com/dropshipping/companies-platform/retailers/sales-channels
//   https://Topdawg.com/privacy  (last modified 2025-08-01)
//
// VERIFIED OFFICIAL FACTS (all from the pages above):
//   - A Dropshipping API EXISTS ("our powerful Dropshipping API and
//     bulk CSV tools"; "automate product imports, sync inventory in
//     real time, and streamline fulfillment"; tracking "usually
//     updated within 24 hours"; orders "shipped directly from the
//     wholesaler to your customer within a couple business days").
//   - API ACCESS IS PREMIER-MEMBERS-ONLY (Retailers FAQ, verbatim:
//     "Yes, the API access add-on is available only to Premier
//     members."; "With TopDawg's API tools and integrations
//     (available to Premier members), you can automate inventory
//     updates and order fulfillment.").
//   - AUTH is an API token: the Privacy Policy states "API access
//     tokens issued by TopDawg are valid for a maximum of 1 year
//     and must be rotated annually. Users are responsible for
//     securely storing their API credentials."
//   - PLANS (per TopDawg's own pricing, corroborated by third
//     parties): Start-Up free (catalog browsing only), Business
//     $49.99/mo ($34.99/mo billed annually), Scale $99.99/mo
//     ($69.99/mo annually), Premier $199.99/mo ($139.99/mo
//     annually); priced PER INTEGRATION; order-processing fees
//     apply on top (amounts unpublished). API access is a Premier
//     feature only.
//   - The catalog is 100% US suppliers; TopDawg covers shipping
//     costs and provides prepaid shipping labels (Suppliers FAQ);
//     orders are routed to the supplier, who ships direct.
//   - Products have variants ("too many variants or duplicate
//     variant options" is a documented sync failure mode).
//
// THE CENTRAL UNVERIFIED FACT — READ BEFORE ANY LIVE CALL:
//   TopDawg publishes NO public developer documentation: no
//   endpoint list, no base URL, no auth header scheme, no rate
//   limits, no sandbox/test environment, no error catalogue, no
//   payload schemas. A site-wide search of topdawg.com returns no
//   developer docs, and no official or community TopDawg MCP
//   exists for seller ops (consistent with the matrix note: no
//   supplier MCP exists for seller ops for ANY supplier in our
//   matrix). The API surface is therefore UNVERIFIED in full.
//   This adapter DOES NOT INVENT endpoint paths: it ships with NO
//   endpoint map, NO base URL and NO auth scheme, and every
//   data-plane method refuses with
//   `supplier_topdawg_api_undocumented` until the caller supplies
//   a verified endpoint map (baseUrl + endpoints + authScheme)
//   taken from the Premier-member API docs. The endpoint map is
//   the ONLY missing piece: money math, variant building,
//   idempotency and unknown-effect handling are fully implemented
//   and proven against mocked responses below.
//
// TEST ENDPOINT MAP (fixture only, NEVER a claim about TopDawg):
//   TOPDAWG_TEST_ENDPOINTS maps the eight map-driven methods to
//   `/__test__/...` paths on the reserved, unresolvable host
//   https://topdawg.test.invalid. The `__test__` prefix and the
//   `.invalid` TLD make the fixture unmistakable: these paths do
//   NOT exist at TopDawg. Tests and the demo run the adapter
//   against this map with a mocked fetch only. The fixture
//   response shapes are documented per method below and are
//   likewise test fixtures — TopDawg's real payload fields are
//   unverified and the parse layer must be re-mapped from the
//   Premier-member API docs before any live call.
//   Fixture shapes:
//     health:        GET  /__test__/health                       -> { ok: true }
//     searchProducts:GET  /__test__/products/search?q=&page=&limit= -> { products: [{ id, title, status }], total }
//     getProduct:    GET  /__test__/products/{id}               -> { id, title, status }
//     getVariants:   GET  /__test__/products/{id}/variants      -> { variants: [{ id, productId, sku, price, currency, stock, shipsFrom }] }
//     getAvailability: GET /__test__/availability?variant={id}  -> { availability: [{ variantId, stock, shipsFrom }] }
//     createOrder:   POST /__test__/orders                      -> { orderId, status }
//     getOrderStatus:GET  /__test__/orders/{id}                 -> { orderId, status }
//     getTracking:   GET  /__test__/orders/{id}/tracking        -> { events: [{ event, at, trackingNumber, carrier, trackingUrl }] }
//
// METHODS WITH NO DOCUMENTED ENDPOINT (named error, never faked):
//   - quoteFreight: no freight-quote endpoint is documented in
//     any public TopDawg source, and TopDawg covers shipping via
//     prepaid labels — a per-order freight cost is unknown via
//     API, never guessed.
//   - getBalance: no wallet/balance endpoint is documented.
//   - payOrder: no standalone payment API is documented; TopDawg
//     orders are paid through the retailer's TopDawg account —
//     the exact mechanism is unverified, so payOrder refuses
//     rather than faking a payment.
//   - cancelOrder: no cancel-order endpoint is documented.
//   - openDispute: no dispute/returns endpoint is documented.
//
// NO SANDBOX: no sandbox or test environment is documented
// publicly. createOrder is therefore CONTRACT_ONLY: it works
// only against a caller-supplied (verified) endpoint map, and
// the create_order capability must be verified_sandbox or
// verified_live via the gate before any real call. `sandboxOnly`
// is true in the sense that this adapter never targets a TopDawg
// production host on its own — it ships with no base URL at all.
//
// RATE LIMITS: none published. The client throttles to 1 req/s
// by default (throttleMs, injectable — tests pass 0). That limit
// is a conservative default, NOT a TopDawg-published limit.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With no apiToken the factory throws
// supplier_adapter_not_configured — never a fake adapter. Tokens
// live at most 1 year (Privacy Policy) and must be rotated
// annually; the adapter does not enforce expiry because no
// expiry field is documented.
//
// MONEY: integer minor units only. Conversion uses DECIMAL-STRING
// parsing (never float math on money). A variant with no price
// is SKIPPED and recorded in adapter.skippedVariants — never
// priced 0, never guessed. Unknowns stay unknown (null + named
// reason).

import {
  supplierAvailabilitySchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

// No public base URL is published by TopDawg. The test base URL
// uses the reserved .invalid TLD: it can never resolve to a real
// host, so a mocked-fetch test can never leak a live call.
export const TOPDAWG_TEST_BASE_URL = "https://topdawg.test.invalid";

// TopDawg API tokens are valid for a maximum of 1 year and must
// be rotated annually (Privacy Policy, last modified 2025-08-01).
export const TOPDAWG_TOKEN_VALIDITY_DAYS = 365;

// TEST FIXTURE ONLY — see the file header. These `/__test__/...`
// paths are not TopDawg endpoints; they exist so the adapter's
// HTTP plumbing, money math, variant building, idempotency and
// unknown-effect handling can be proven against mocked responses.
// A live build replaces this map with the verified endpoint map
// from the Premier-member API docs. The five methods with no
// documented endpoint (freight, balance, pay, cancel, dispute)
// are deliberately ABSENT from this map.
export const TOPDAWG_TEST_ENDPOINTS = {
  health: { method: "GET", path: "/__test__/health" },
  searchProducts: { method: "GET", path: "/__test__/products/search" },
  getProduct: { method: "GET", path: "/__test__/products/{id}" },
  getVariants: { method: "GET", path: "/__test__/products/{id}/variants" },
  getAvailability: { method: "GET", path: "/__test__/availability" },
  createOrder: { method: "POST", path: "/__test__/orders" },
  getOrderStatus: { method: "GET", path: "/__test__/orders/{id}" },
  getTracking: { method: "GET", path: "/__test__/orders/{id}/tracking" },
};

// TopDawg USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor / banggoodUsdToMinor: "12.34" -> 1234, "7.255" ->
// 726 (half-up on the third decimal), 6.2 -> 620. Returns null
// when the value carries no price at all.
export function topdawgUsdToMinor(value) {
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

// Variant identity: a TopDawg variant is a product + a variant
// option within it, so the providerVariantId carries both,
// pipe-separated (same convention as Banggood).
export function topdawgVariantId(productId, variantId) {
  return `${productId}|${variantId ?? "-"}`;
}

export function parseTopdawgVariantId(providerVariantId) {
  const [productId, variantId] = String(providerVariantId ?? "").split("|");
  if (!productId) return null;
  return { productId, variantId: variantId && variantId !== "-" ? variantId : null };
}

function parseStock(stock) {
  if (stock === null || stock === undefined || stock === "") return null;
  const n = parseInt(String(stock).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTopdawgSupplierAdapter(options = {}) {
  const {
    apiToken = null,
    baseUrl = null,
    endpoints = null,
    authScheme = null,
    fetchImpl = globalThis.fetch,
    throttleMs = 1000,
  } = options;

  if (!apiToken) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "TopDawg adapter needs an apiToken passed via options (Premier-member API token, valid at most 1 year — credentials are resolved by the caller, never read from env/vault by the adapter)",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "TopDawg adapter needs a fetch implementation");
  }

  let lastRequestAt = 0;
  const orders = new Map(); // providerOrderId -> order result
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId
  const adapter = { providerCode: "topdawg", sandboxOnly: true, skippedVariants: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  // The endpoint map, base URL and auth scheme are all UNVERIFIED
  // for TopDawg (no public developer docs exist). Until the caller
  // supplies them from the Premier-member API docs, no HTTP call
  // is attempted at all — the method refuses with a named error.
  function requireApi(methodName) {
    if (!baseUrl || !endpoints || !authScheme) {
      throw supplierError(
        "supplier_topdawg_api_undocumented",
        `TopDawg ${methodName} cannot run: TopDawg publishes no public endpoint documentation (no base URL, no endpoint list, no auth header scheme), so no endpoint is known — the verified endpoint map (baseUrl + endpoints + authScheme) from the Premier-member API docs must be supplied via options; nothing is guessed`,
      );
    }
    const entry = endpoints[methodName];
    if (!entry || !entry.path) {
      throw supplierError(
        "supplier_topdawg_api_undocumented",
        `TopDawg ${methodName} cannot run: the supplied endpoint map has no ${methodName} entry — the endpoint is unknown, never guessed`,
      );
    }
    return entry;
  }

  function tdError(code, message) {
    return supplierError(code, message);
  }

  async function tdRequest(methodName, { params = {}, query = {}, body = null } = {}) {
    const entry = requireApi(methodName);
    const path = String(entry.path).replace(/\{(\w+)\}/g, (_, name) => {
      const value = params[name];
      if (value === undefined || value === null || value === "") {
        throw tdError("supplier_topdawg_api_undocumented", `TopDawg ${methodName} needs path parameter {${name}} and none was supplied`);
      }
      return encodeURIComponent(String(value));
    });
    const queryString = Object.keys(query).length > 0 ? `?${new URLSearchParams(query).toString()}` : "";
    const url = `${baseUrl}${path}${queryString}`;
    await throttle();
    let response;
    try {
      response = await fetchImpl(url, {
        method: entry.method ?? "GET",
        headers: { "Content-Type": "application/json", Authorization: `${authScheme} ${apiToken}` },
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw tdError("supplier_topdawg_unreachable", `TopDawg request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.status < 200 || response.status >= 300 || payload?.ok === false) {
      const message = payload?.error?.message ?? payload?.error ?? payload?.message ?? `HTTP ${response.status}`;
      throw tdError("supplier_topdawg_error", `TopDawg ${methodName} failed (HTTP ${response.status}): ${message}`);
    }
    return payload;
  }

  // ---- catalog (map-driven; see TOPDAWG_TEST_ENDPOINTS) -----------

  adapter.health = async () => {
    const started = Date.now();
    await tdRequest("health");
    return { ok: true, provider: "topdawg", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", page = 1, size = 20 } = {}) => {
    const data = await tdRequest("searchProducts", {
      query: {
        q: String(query ?? ""),
        page: String(page),
        limit: String(Math.min(100, Math.max(1, size))),
      },
    });
    const list = data?.products ?? [];
    const products = list.map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.id),
        title: p.title ?? String(p.id),
        status: p.status === "inactive" ? "inactive" : "active",
      }),
    );
    return { products, total: data?.total ?? products.length };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const data = await tdRequest("getProduct", { params: { id: providerProductId } });
    if (!data?.id && !data?.title) {
      throw tdError("supplier_product_not_found", `no such TopDawg product: ${providerProductId}`);
    }
    return supplierProductSchema.parse({
      providerProductId: String(data.id ?? providerProductId),
      title: data.title ?? String(providerProductId),
      status: data.status === "inactive" ? "inactive" : "active",
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const data = await tdRequest("getVariants", { params: { id: providerProductId } });
    const rawVariants = data?.variants ?? [];
    adapter.skippedVariants = [];
    const variants = [];
    for (const v of rawVariants) {
      const vid = topdawgVariantId(providerProductId, v.id ?? v.variantId);
      const priceMinor = topdawgUsdToMinor(v.price);
      if (priceMinor === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "topdawg_variant_no_price" });
        continue;
      }
      if (priceMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "topdawg_variant_negative_price" });
        continue;
      }
      const stock = parseStock(v.stock);
      if (stock === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "topdawg_variant_stock_unknown" });
        continue;
      }
      variants.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: String(providerProductId),
          sku: v.sku ?? vid,
          priceMinor,
          currency: v.currency ?? "USD",
          stock,
        }),
      );
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseTopdawgVariantId(providerVariantId);
      if (!parsed) {
        throw tdError("supplier_topdawg_error", `cannot parse TopDawg variant id ${providerVariantId} (expected product|variant)`);
      }
      const data = await tdRequest("getAvailability", {
        query: { variant: providerVariantId },
      });
      const entry = (data?.availability ?? []).find(
        (row) => String(row.variantId) === String(providerVariantId),
      );
      const stock = entry ? parseStock(entry.stock) : null;
      if (stock === null) {
        throw tdError(
          "supplier_topdawg_error",
          `TopDawg stock for variant ${providerVariantId} is unknown (no matching availability row) — unknown, never guessed`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: stock > 0,
          stock,
          // TopDawg is 100% US suppliers; the fixture names the
          // shipping warehouse, defaulting to US when unnamed.
          shipsFrom: entry.shipsFrom ?? "US",
        }),
      );
    }
    return results;
  };

  // ---- freight: NO documented endpoint ------------------------------
  adapter.quoteFreight = async () => {
    throw tdError(
      "supplier_topdawg_api_undocumented",
      "TopDawg documents no freight-quote endpoint in any public source, and TopDawg covers shipping costs with prepaid labels (USPS/UPS/FedEx) — a per-order freight cost is unknown via API, never guessed",
    );
  };

  // ---- balance: NO documented endpoint ------------------------------
  adapter.getBalance = async () => {
    throw tdError(
      "supplier_topdawg_api_undocumented",
      "TopDawg documents no wallet/balance endpoint in any public source — balance is unknown, never faked",
    );
  };

  // ---- orders (CONTRACT_ONLY — no sandbox is published) ------------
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
      throw tdError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    for (const [field, value] of [
      ["shippingProvince", shippingProvince],
      ["shippingCity", shippingCity],
      ["shippingCustomerName", shippingCustomerName],
      ["shippingAddress", shippingAddress],
      ["shippingPostcode", shippingPostcode],
      ["shippingTelephone", shippingTelephone],
    ]) {
      if (!value) {
        throw tdError("supplier_order_field_missing", `createOrder needs ${field} for a TopDawg order (never guessed)`);
      }
    }
    if (currency !== "USD") {
      throw tdError("supplier_order_field_missing", `TopDawg orders price in USD, got currency ${currency}`);
    }
    // Stock-check every line first: an out-of-stock line refuses
    // the order before any TopDawg order is placed.
    const orderLines = [];
    for (const line of lines) {
      const parsed = parseTopdawgVariantId(line.providerVariantId);
      if (!parsed) {
        throw tdError("supplier_topdawg_error", `cannot parse TopDawg variant id ${line.providerVariantId} (expected product|variant)`);
      }
      const availability = await adapter.getAvailability({ variants: [{ providerVariantId: line.providerVariantId }], destinationCountry });
      if (availability[0].stock < line.quantity) {
        throw tdError(
          "supplier_out_of_stock",
          `TopDawg variant ${line.providerVariantId} has ${availability[0].stock} in stock, ${line.quantity} requested`,
        );
      }
      orderLines.push({
        productId: parsed.productId,
        ...(parsed.variantId ? { variantId: parsed.variantId } : {}),
        quantity: line.quantity,
      });
    }
    let data;
    try {
      data = await tdRequest("createOrder", {
        body: {
          idempotencyKey,
          lines: orderLines,
          destinationCountry: destinationCountry ?? shippingCountry ?? "US",
          shippingProvince,
          shippingCity,
          shippingCustomerName,
          shippingAddress,
          ...(shippingAddress2 ? { shippingAddress2 } : {}),
          shippingPostcode,
          shippingTelephone,
          currency: "USD",
        },
      });
    } catch (err) {
      // A failure after the request was sent may still have
      // placed the order: the effect is UNKNOWN, never FAILED.
      // No API reconciliation path is documented for TopDawg —
      // reconcile in the TopDawg dashboard before any retry.
      if (err.code === "supplier_topdawg_unreachable") {
        throw tdError("supplier_order_unknown_effect", `TopDawg createOrder outcome unknown (${err.message}) — reconcile in the TopDawg dashboard before retrying; no API reconciliation path is documented`);
      }
      throw err;
    }
    if (!data?.orderId) {
      throw tdError("supplier_topdawg_error", "TopDawg createOrder returned no orderId");
    }
    const result = {
      providerOrderId: String(data.orderId),
      externalNumber: String(idempotencyKey),
      effect: "created",
      status: data.status ?? "created",
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // ---- pay: NO documented endpoint ----------------------------------
  adapter.payOrder = async () => {
    throw tdError(
      "supplier_topdawg_api_undocumented",
      "TopDawg documents no standalone payment API in any public source — orders are paid through the retailer's TopDawg account, and the exact mechanism is unverified, so payOrder refuses rather than faking a payment",
    );
  };

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const data = await tdRequest("getOrderStatus", { params: { id: providerOrderId } });
    if (!data?.status) {
      throw tdError("supplier_order_not_found", `no such TopDawg order: ${providerOrderId}`);
    }
    return { providerOrderId, status: String(data.status) };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const data = await tdRequest("getTracking", { params: { id: providerOrderId } });
    const events = data?.events ?? [];
    return events.map((e) => ({
      event: e.event ?? "tracking_update",
      at: e.at ?? null,
      providerOrderId,
      trackingNumber: e.trackingNumber ?? null,
      carrier: e.carrier ?? null,
      trackingUrl: e.trackingUrl ?? null,
    }));
  };

  // ---- cancel: NO documented endpoint -------------------------------
  adapter.cancelOrder = async () => {
    throw tdError(
      "supplier_topdawg_api_undocumented",
      "TopDawg documents no cancel-order endpoint in any public source — cancel is unsupported, never faked (cancel from the TopDawg dashboard instead)",
    );
  };

  // ---- dispute: NO documented endpoint ------------------------------
  adapter.openDispute = async () => {
    throw tdError(
      "supplier_topdawg_api_undocumented",
      "TopDawg documents no dispute/returns endpoint in any public source — dispute is unsupported, never faked",
    );
  };

  return adapter;
}
