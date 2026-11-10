// @botsteam-commerce/supplier — Printify adapter (REST API v1).
//
// Built against the OFFICIAL Printify API reference at
// developers.printify.com, read in full and verified 2026-11-10
// (4,933 lines: Overview, Authentication, Access scopes, API
// basics, Shops, Catalog v1, Products, Orders, Support Requests,
// Uploads, Webhooks, Events, Personalization, v2 catalog).
// Base URL: https://api.printify.com/v1/
// Auth: Personal Access Token (valid 1 year, shown once at
// generation, My Profile -> Connections) sent as
// `Authorization: Bearer <token>`, plus a `User-Agent` header
// (required by the docs on every request). OAuth 2.0 (6-hour
// access tokens, refresh tokens, app registration via Typeform,
// review up to 1 week) is documented but NOT implemented here:
// this adapter is the single-merchant PAT path; OAuth is a
// separate, owner-approved addition.
// Scopes the token needs for this adapter: shops.read,
// catalog.read, products.read, orders.read, orders.write,
// print_providers.read. (products.write / uploads.read /
// uploads.write / webhooks.* are NOT needed: this adapter never
// creates products, uploads artwork or manages webhooks.)
//
// ⚠️⚠️⚠️ PRINTIFY HAS NO SANDBOX — TEST ORDERS ARE REAL, PAID ORDERS.
// The word "sandbox" appears ZERO times in the entire official
// reference (verified by full-text search 2026-11-10). There is
// no sandbox host, no sandbox flag, no test mode, no simulatePay.
// POST /v1/shops/{shop_id}/orders.json creates a REAL order in
// a REAL shop and charges the merchant's stored payment method
// (a failed charge surfaces as status `payment-not-received`).
// The matrix already records this ("test orders hit real
// infrastructure... you'll pay for the test order"). The
// adapter therefore sets `sandboxOnly: false` and its
// `create_order` capability MUST stay CONTRACT_ONLY / unverified
// until the owner explicitly authorises a live order with a
// budget. NEVER place a live order of any kind without the
// owner's explicit yes + budget. This build is verified against
// MOCKED Printify responses only. Note: creation alone does NOT
// send the order to production — the order is created
// `pending` / `on-hold` and the merchant reviews it; sending
// to production is a SEPARATE call
// (POST .../orders/{id}/send_to_production.json) which this
// adapter DELIBERATELY never makes. A mistakenly created live
// order can still be cancelled while it is on-hold.
// (The matrix also claims "a Custom Integration shop gives a
// sandbox shop ID, not a sandbox API" — that claim could NOT be
// verified in the official reference read here and is NOT
// relied on: do not treat any shop as a sandbox.)
//
// POD MODEL — READ THIS BEFORE REASONING ABOUT STOCK:
// Printify is print-on-demand. Products are made to order by a
// print provider; there is NO warehouse stock count anywhere in
// the API. A variant carries only `is_available` (boolean —
// "Actual stock status of the variant, if false, the variant is
// out of stock and vice versa") and `is_enabled` (whether the
// merchant offers it). The framework schemas still require an
// integer `stock`, so this adapter encodes the boolean as a
// LOWER BOUND, never a measured count:
//   available variant -> stock 1 ("at least one unit can be
//     made to order"; Printify publishes no count, so 1 is the
//     smallest honest number — it understates, never overstates)
//   unavailable variant -> stock 0 (cannot be ordered)
// `createOrder` checks the `is_available` BOOLEAN, never the
// encoded count, and refuses with `supplier_out_of_stock` when
// false. `getAvailability` reports the same boolean as
// `inStock`. If the framework ever allows a null stock, this
// encoding should be replaced with null + the reason
// `printify_stock_uncountable`. The constant
// PRINTIFY_POD_STOCK_AVAILABLE marks every place the encoding
// is used — grep for it before changing stock semantics.
//
// MONEY: Printify money is ALREADY integer minor units (cents)
// everywhere in v1 — variant `price` / `cost`, order
// `total_price` / `total_shipping` / `total_tax`, line-item
// `cost` / `shipping_cost`, shipping-quote values, catalog
// shipping-profile `cost`. There is NO decimal conversion:
// `printifyMinor` only VALIDATES that a value is an integer
// (number or integer string) and rejects anything else (never
// rounds, never float math). `priceMinor` on a variant is the
// FULFILLMENT COST (`variant.cost`) — what the merchant pays
// Printify — NOT the merchant's retail price (`variant.price`,
// the price the shop charges the buyer). The framework has no
// field for the retail price, so it is not surfaced; the demo's
// selling price is OUR calculation (cost + freight + margin),
// exactly like CJ/Banggood.
// CURRENCY: v1 product/order responses carry NO currency field.
// The adapter therefore takes `currency` as a factory option
// (default "USD") — it MUST be the shop's actual Printify
// settlement currency, confirmed against the live shop; the
// default is an assumption, flagged here, not a verified fact.
// Catalog shipping profiles DO carry a currency per profile;
// the adapter does not mix that source in.
//
// ENDPOINTS MAPPED (all v1, all under /v1/):
//   GET  /shops.json                                  health
//   GET  /shops/{shop}/products.json?page=&limit=     search (list; NO keyword search — the query is a
//                                                    client-side title filter on the fetched page)
//   GET  /shops/{shop}/products/{id}.json             getProduct, getVariants, availability pre-check
//   GET  /catalog/blueprints/{bp}/print_providers/{pp}.json
//                                                    provider location.country -> shipsFrom
//   GET  /catalog/blueprints/{bp}/print_providers/{pp}/shipping.json
//                                                    handling_time {value, unit:"day"} -> freight days
//   POST /shops/{shop}/orders/shipping.json           freight quotes (cents, per shipping method)
//   POST /shops/{shop}/orders.json                    createOrder (external_id = idempotency key)
//   GET  /shops/{shop}/orders/{id}.json               getOrderStatus, getTracking, cancel pre-check
//   POST /shops/{shop}/orders/{id}/cancel.json        cancelOrder (on-hold / payment-not-received only)
//   POST /shops/{shop}/orders/{id}/support-requests/refund
//                                                    openDispute (refund support request)
//   GET  /shops/{shop}/orders.json?status=&sku=       (used only for unknown-effect reconciliation
//                                                    guidance — the adapter never calls it itself)
//
// METHODS WITH NO API (named error, never fabricated data):
//   - getBalance: the word "balance" appears ZERO times in the
//     official reference — no wallet/balance endpoint exists.
//   - payOrder: there is NO pay endpoint. Orders are charged to
//     the merchant's stored payment method at submission; a
//     failed charge is status `payment-not-received`, retried
//     from the Printify dashboard. Never faked.
//   - Product creation / artwork upload / webhooks / product
//     publishing are real API surface but OUTSIDE the 13-method
//     adapter contract and not implemented here.
//
// RATE LIMITS (Overview / API Usage Guidelines, per
// integration, identified per account not per token):
//   global 600 requests/min; Catalog endpoints a separate
//   100/min on top of the global limit; 429 on excess;
//   product publishing 200 requests / 30 min; error responses
//   must stay under 5% of total requests. The client throttles
//   to 100 ms by default (throttleMs, injectable — tests pass
//   0) and to 600 ms for Catalog calls (catalogThrottleMs,
//   injectable) so the 100/min catalog limit is respected.
//   Support requests are separately limited to 1/min per user
//   (429 + Retry-After) — the adapter does not auto-retry 429s.
//
// ORDER LIFECYCLE (status values, verified): pending,
// on-hold, sending-to-production, in-production, canceled,
// fulfilled, partially-fulfilled, payment-not-received,
// has-issues, cost-calculation, unfulfillable,
// sending_to_production_delegate(_sync), source-check-failed.
// Line-item statuses: on-hold, in-production,
// sending-to-production, has-issues, fulfilled, canceled.
// Shipping methods (integer): 1 standard, 2 priority
// (transitional name "express"), 3 printify_express, 4 economy.
// Method 4 (economy) cannot be used when creating a product
// with an order — the product must already exist.
//
// CREDENTIALS: the adapter NEVER reads env or the vault.
// Callers pass a Personal Access Token + shopId via options
// (vault refs are resolved by the caller). Without both, the
// factory throws supplier_adapter_not_configured — never a
// fake adapter. The shopId is resolved by the caller via
// GET /v1/shops.json (the docs' own "Retrieving Shop ID"
// flow); the adapter does not guess which shop to use when
// an account has several.
//
// UNVERIFIED FROM THE PUBLIC DOCS (recorded, never assumed):
//   - Whether POST orders/shipping.json accepts a country-only
//     address_to (the doc example sends a full address; this
//     adapter sends country + whatever address fields the
//     caller passed, and flags the gap).
//   - Whether address_to.email / .phone are required on order
//     submission (examples include them; the field table does
//     not mark them required — this adapter sends them only
//     when the caller passes shippingEmail / shippingTelephone).
//   - Single-word buyer names: the adapter splits
//     shippingCustomerName on the last space (first/last);
//     a name with no space sends last_name "" — may 422 live.
//   - The single-product / single-order GET response shape:
//     the docs' list endpoints wrap in {data, total, ...};
//     single-GET examples show the bare object. This adapter
//     accepts both (payload.data ?? payload).
//   - The v2 catalog (/v2/catalog/...) covers blueprints,
//     print providers, variants and shipping with a different
//     shape; v1 is used throughout here because v1 covers
//     shops, products and orders end to end and the docs say
//     existing v1 integrations keep working.
//   - The matrix's "Custom Integration sandbox shop ID" claim
//     (see NO SANDBOX note above).

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

export const PRINTIFY_BASE_URL = "https://api.printify.com/v1";

// POD stock encoding (see header): Printify publishes no stock
// count, only is_available. 1 = "at least one unit can be made
// to order" (a lower bound, never a measured count); 0 = cannot
// be ordered. createOrder checks is_available, never this number.
export const PRINTIFY_POD_STOCK_AVAILABLE = 1;
export const PRINTIFY_POD_STOCK_UNAVAILABLE = 0;

export const PRINTIFY_SHIPPING_METHODS = {
  standard: 1,
  priority: 2,
  express: 2, // transitional name for method 2 (priority)
  printify_express: 3,
  economy: 4,
};

export const PRINTIFY_SHIPPING_METHOD_NAMES = {
  1: "standard",
  2: "priority",
  3: "printify_express",
  4: "economy",
};

// Support-request refund reasons (verified enum, Support
// Requests section). Free-text dispute reasons are mapped onto
// this enum; an unmappable reason refuses with
// supplier_printify_dispute_reason_unsupported, never guessed.
export const PRINTIFY_DISPUTE_REASONS = [
  "image_quality",
  "incorrect_item",
  "shipping_issues",
  "stained_or_damaged_item",
  "wrong_color_or_size",
  "wrong_design",
];

// Printify money is already integer minor units (cents).
// Validate only: accept integer numbers and integer strings,
// reject decimals / non-numbers (return null = no price).
// Never rounds, never float math.
export function printifyMinor(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : null;
  }
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

// Variant identity: Printify needs product_id + variant_id to
// order, ship-quote and price a variant, and blueprint_id +
// print_provider_id to resolve the provider's country
// (shipsFrom) and handling time (freight days) — so the
// providerVariantId carries all four, pipe-separated.
export function printifyVariantId(productId, variantId, blueprintId, printProviderId) {
  return `${productId}|${variantId}|${blueprintId}|${printProviderId}`;
}

export function parsePrintifyVariantId(providerVariantId) {
  const parts = String(providerVariantId ?? "").split("|");
  if (parts.length !== 4 || parts.some((p) => p === "")) return null;
  const [productId, variantId, blueprintId, printProviderId] = parts;
  return { productId, variantId, blueprintId, printProviderId };
}

// Map a free-text dispute reason onto Printify's refund-reason
// enum. Returns null when nothing matches — the caller refuses
// rather than guessing an enum value.
export function printifyDisputeReason(reason) {
  if (!reason) return null;
  const text = String(reason).toLowerCase();
  if (/damag|stain|torn|ripped|defect|broken|dirty/.test(text)) return "stained_or_damaged_item";
  if (/wrong design|design.*wrong|misprint|wrong print/.test(text)) return "wrong_design";
  if (/wrong (color|colour|size)|wrong size|wrong color|wrong colour/.test(text)) return "wrong_color_or_size";
  if (/wrong (item|product)|incorrect item|incorrect product/.test(text)) return "incorrect_item";
  if (/quality|blurry|faded|print quality|low.?res/.test(text)) return "image_quality";
  if (/ship|deliver|lost|late|tracking|never arrived|not arrived/.test(text)) return "shipping_issues";
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPrintifySupplierAdapter(options = {}) {
  const {
    accessToken = null,
    shopId = null,
    currency = "USD",
    baseUrl = PRINTIFY_BASE_URL,
    userAgent = "botsteam-commerce-printify-adapter/1.0",
    fetchImpl = globalThis.fetch,
    throttleMs = 100,
    catalogThrottleMs = 600,
  } = options;

  if (!accessToken || !shopId) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Printify adapter needs an accessToken (Personal Access Token, valid 1 year, My Profile -> Connections) and a shopId (resolved by the caller via GET /v1/shops.json) passed via options — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw supplierError(
      "supplier_adapter_not_configured",
      `Printify adapter needs a 3-letter currency code for the shop's settlement currency, got ${currency}`,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "Printify adapter needs a fetch implementation");
  }

  const shop = String(shopId);
  let lastRequestAt = 0;
  let lastCatalogAt = 0;
  const orders = new Map(); // providerOrderId -> order result
  const byIdempotency = new Map(); // idempotencyKey (external_id) -> providerOrderId
  const providerCountryCache = new Map(); // "blueprint|provider" -> country code
  const handlingDaysCache = new Map(); // "blueprint|provider" -> days
  const adapter = { providerCode: "printify", sandboxOnly: false, skippedVariants: [] };

  async function throttle(catalog = false) {
    const waitMs = catalog ? catalogThrottleMs : throttleMs;
    if (waitMs <= 0) return;
    const last = catalog ? lastCatalogAt : lastRequestAt;
    const now = Date.now();
    const wait = last + waitMs - now;
    if (wait > 0) await sleep(wait);
    if (catalog) lastCatalogAt = Date.now();
    else lastRequestAt = Date.now();
  }

  // One Printify call. Returns { status, payload, retryAfter }.
  // `catalog` selects the slower catalog throttle (100/min).
  async function rawRequest(path, { method = "GET", body = null, catalog = false } = {}) {
    await throttle(catalog);
    const url = `${baseUrl}${path}`;
    const headers = {
      "Content-Type": "application/json;charset=utf-8",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": userAgent,
    };
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_printify_unreachable", `Printify request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const retryAfter = response.headers?.get?.("Retry-After") ?? null;
    return { status: response.status, payload, retryAfter };
  }

  function checkSuccess(status, payload, path, retryAfter = null) {
    if (status >= 200 && status < 300) {
      // Paginated list responses ({ current_page, data: [...],
      // total, ... }) keep their wrapper — the caller needs
      // `total` as well as `data`. Everything else unwraps .data
      // when present (single-GET responses are bare objects).
      if (payload && Array.isArray(payload.data) && typeof payload.total === "number") return payload;
      return payload?.data ?? payload;
    }
    const code = payload?.code ?? payload?.errors?.code ?? status;
    const message =
      payload?.message ?? payload?.errors?.reason ?? payload?.error_description ?? payload?.error ?? `HTTP ${status}`;
    const retry = retryAfter ? ` (Retry-After: ${retryAfter})` : "";
    const hint =
      status === 401
        ? " — Personal Access Token is wrong, expired (1-year validity) or revoked; generate a new one in My Profile -> Connections"
        : status === 403
          ? " — the token lacks the scope this endpoint needs (shops.read / catalog.read / products.read / orders.read / orders.write / print_providers.read)"
          : status === 429
            ? " — rate limit exceeded (global 600/min, catalog 100/min, support requests 1/min); wait before retrying"
            : "";
    const error = supplierError("supplier_printify_error", `Printify ${path} failed (HTTP ${status}, code ${code}): ${message}${retry}${hint}`);
    // The payload is kept on the error: a 409 duplicate-order
    // (code 8503) carries the existing order's id, which
    // createOrder needs for idempotent recovery.
    error.payload = payload ?? null;
    throw error;
  }

  async function pfRequest(path, { method = "GET", body = null, catalog = false } = {}) {
    const { status, payload, retryAfter } = await rawRequest(path, { method, body, catalog });
    return checkSuccess(status, payload, path, retryAfter);
  }

  function pfError(code, message) {
    return supplierError(code, message);
  }

  // ---- shared lookups -------------------------------------------

  async function getShopProduct(providerProductId) {
    let data;
    try {
      data = await pfRequest(`/shops/${shop}/products/${encodeURIComponent(providerProductId)}.json`);
    } catch (err) {
      if (err.code === "supplier_printify_error" && /HTTP 404/.test(err.message)) {
        throw pfError("supplier_product_not_found", `no such Printify product in shop ${shop}: ${providerProductId}`);
      }
      throw err;
    }
    if (!data || typeof data !== "object" || !data.id) {
      throw pfError("supplier_product_not_found", `no such Printify product in shop ${shop}: ${providerProductId}`);
    }
    return data;
  }

  function findProductVariant(product, variantId) {
    return (product.variants ?? []).find((v) => String(v.id) === String(variantId)) ?? null;
  }

  // Print provider's location country (ISO alpha-2) — the honest
  // shipsFrom for a POD variant. Cached per blueprint+provider.
  // Fail-closed: an unknown country is never guessed.
  async function getProviderCountry(blueprintId, printProviderId) {
    const key = `${blueprintId}|${printProviderId}`;
    const cached = providerCountryCache.get(key);
    if (cached) return cached;
    const data = await pfRequest(
      `/catalog/blueprints/${encodeURIComponent(blueprintId)}/print_providers/${encodeURIComponent(printProviderId)}.json`,
      { catalog: true },
    );
    const country = data?.location?.country ?? null;
    if (!country || typeof country !== "string") {
      throw pfError(
        "supplier_printify_error",
        `Printify catalog returned no location.country for blueprint ${blueprintId} / print provider ${printProviderId} — shipsFrom is unknown, never guessed`,
      );
    }
    providerCountryCache.set(key, country);
    return country;
  }

  // Catalog handling time in days for a blueprint+provider —
  // the only transit-time signal the official API publishes
  // ("The standard shipping timeframe for a blueprint from a
  // specific print provider", {value, unit:"day"}). Cached.
  // A missing / non-day handling time refuses the quote:
  // days are never guessed.
  async function getHandlingDays(blueprintId, printProviderId) {
    const key = `${blueprintId}|${printProviderId}`;
    const cached = handlingDaysCache.get(key);
    if (cached !== undefined) return cached;
    const data = await pfRequest(
      `/catalog/blueprints/${encodeURIComponent(blueprintId)}/print_providers/${encodeURIComponent(printProviderId)}/shipping.json`,
      { catalog: true },
    );
    const handling = data?.handling_time ?? null;
    if (!handling || handling.unit !== "day" || typeof handling.value !== "number" || handling.value < 1) {
      throw pfError(
        "supplier_freight_unavailable",
        `Printify catalog has no handling_time in days for blueprint ${blueprintId} / print provider ${printProviderId} — freight days are unknown, never guessed`,
      );
    }
    const days = Math.max(1, Math.trunc(handling.value));
    handlingDaysCache.set(key, days);
    return days;
  }

  function splitCustomerName(name) {
    const trimmed = String(name).trim();
    const idx = trimmed.lastIndexOf(" ");
    if (idx <= 0) return { first_name: trimmed, last_name: "" };
    return { first_name: trimmed.slice(0, idx), last_name: trimmed.slice(idx + 1) };
  }

  // ---- catalog ---------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    const shops = await pfRequest("/shops.json");
    if (!Array.isArray(shops)) {
      throw pfError("supplier_printify_error", "Printify GET /v1/shops.json returned no shop list");
    }
    return { ok: true, provider: "printify", latencyMs: Date.now() - started };
  };

  // Printify v1 documents NO keyword search and NO category
  // filter for shop products: the list endpoint is paginated
  // only (?page=&limit=). The query is therefore a client-side
  // title filter applied to the fetched page (documented
  // limitation — total is the shop total without a query, and
  // the page-scoped match count with one).
  adapter.searchProducts = async ({ query = "", page = 1, size = 20 } = {}) => {
    const limit = Math.min(100, Math.max(1, size));
    const data = await pfRequest(
      `/shops/${shop}/products.json?${new URLSearchParams({ page: String(page), limit: String(limit) }).toString()}`,
    );
    // List responses wrap in { current_page, data: [...], total,
    // ... } — but checkSuccess unwraps .data, so the call may
    // arrive here as the bare array. Accept both shapes.
    const list = Array.isArray(data) ? data : (data?.data ?? []);
    const total = Array.isArray(data) ? data.length : (data?.total ?? list.length);
    const needle = String(query ?? "").trim().toLowerCase();
    const filtered = needle
      ? list.filter((p) => String(p.title ?? "").toLowerCase().includes(needle))
      : list;
    const products = filtered.map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.id),
        title: p.title ?? String(p.id),
        // A product the API returns exists; `visible: false`
        // means it is hidden from the sales channel.
        status: p.visible === false ? "inactive" : "active",
      }),
    );
    return { products, total: needle ? products.length : total };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const data = await getShopProduct(providerProductId);
    return supplierProductSchema.parse({
      providerProductId: String(data.id),
      title: data.title,
      status: data.visible === false ? "inactive" : "active",
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const product = await getShopProduct(providerProductId);
    adapter.skippedVariants = [];
    const variants = [];
    for (const v of product.variants ?? []) {
      const vid = printifyVariantId(product.id, v.id, product.blueprint_id, product.print_provider_id);
      if (v.is_enabled === false) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "printify_variant_disabled" });
        continue;
      }
      // priceMinor is the FULFILLMENT COST (variant.cost, integer
      // cents) — what the merchant pays Printify — not the
      // merchant's retail price (variant.price).
      const costMinor = printifyMinor(v.cost);
      if (costMinor === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "printify_variant_no_cost" });
        continue;
      }
      if (costMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "printify_variant_negative_cost" });
        continue;
      }
      variants.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: String(product.id),
          sku: v.sku ?? String(v.id),
          priceMinor: costMinor,
          currency,
          // POD: no stock count exists — see header. 1 means "at
          // least one unit can be made to order", 0 means the
          // variant is not available. Never a measured count.
          stock: v.is_available === false ? PRINTIFY_POD_STOCK_UNAVAILABLE : PRINTIFY_POD_STOCK_AVAILABLE,
        }),
      );
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parsePrintifyVariantId(providerVariantId);
      if (!parsed) {
        throw pfError(
          "supplier_printify_error",
          `cannot parse Printify variant id ${providerVariantId} (expected product|variant|blueprint|printProvider)`,
        );
      }
      const product = await getShopProduct(parsed.productId);
      const variant = findProductVariant(product, parsed.variantId);
      if (!variant) {
        throw pfError(
          "supplier_printify_error",
          `Printify product ${parsed.productId} has no variant ${parsed.variantId} — availability is unknown, never guessed`,
        );
      }
      const shipsFrom = await getProviderCountry(parsed.blueprintId, parsed.printProviderId);
      const inStock = variant.is_available !== false && variant.is_enabled !== false;
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock,
          // POD encoding — see header: 1 = at least one unit can
          // be made to order, 0 = cannot be ordered.
          stock: inStock ? PRINTIFY_POD_STOCK_AVAILABLE : PRINTIFY_POD_STOCK_UNAVAILABLE,
          shipsFrom,
        }),
      );
    }
    return results;
  };

  adapter.quoteFreight = async ({
    destinationCountry,
    lines = [],
    shippingAddress,
    shippingAddress2,
    shippingCity,
    shippingProvince,
    shippingPostcode,
    shippingCustomerName,
    shippingEmail,
    shippingTelephone,
  } = {}) => {
    if (!destinationCountry) {
      throw pfError("supplier_order_field_missing", "quoteFreight needs a destinationCountry");
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      throw pfError("supplier_order_field_missing", "quoteFreight needs at least one line");
    }
    const parsedLines = lines.map((line) => {
      const parsed = parsePrintifyVariantId(line.providerVariantId);
      if (!parsed) {
        throw pfError(
          "supplier_printify_error",
          `cannot parse Printify variant id ${line.providerVariantId} (expected product|variant|blueprint|printProvider)`,
        );
      }
      return { ...parsed, quantity: line.quantity ?? 1 };
    });
    // Days come from the catalog handling_time per distinct
    // blueprint+provider; the slowest leg governs the order.
    // A missing handling time refuses the whole quote.
    let days = 0;
    const seen = new Set();
    for (const line of parsedLines) {
      const key = `${line.blueprintId}|${line.printProviderId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      days = Math.max(days, await getHandlingDays(line.blueprintId, line.printProviderId));
    }
    const addressTo = { country: destinationCountry };
    if (shippingCustomerName) Object.assign(addressTo, splitCustomerName(shippingCustomerName));
    if (shippingAddress) addressTo.address1 = shippingAddress;
    if (shippingAddress2) addressTo.address2 = shippingAddress2;
    if (shippingCity) addressTo.city = shippingCity;
    if (shippingProvince) addressTo.region = shippingProvince;
    if (shippingPostcode) addressTo.zip = shippingPostcode;
    if (shippingEmail) addressTo.email = shippingEmail;
    if (shippingTelephone) addressTo.phone = shippingTelephone;
    const costs = await pfRequest(`/shops/${shop}/orders/shipping.json`, {
      method: "POST",
      body: {
        line_items: parsedLines.map((line) => ({
          product_id: line.productId,
          variant_id: Number(line.variantId),
          quantity: line.quantity,
        })),
        address_to: addressTo,
      },
    });
    const quotes = [];
    for (const [key, service] of [
      ["standard", "standard"],
      ["express", "express"],
      ["priority", "priority"],
      ["printify_express", "printify_express"],
      ["economy", "economy"],
    ]) {
      const costMinor = printifyMinor(costs?.[key]);
      if (costMinor === null) continue; // method not offered for this order: skipped, never zero
      quotes.push(
        supplierFreightQuoteSchema.parse({
          service,
          costMinor,
          currency,
          days,
        }),
      );
    }
    if (quotes.length === 0) {
      throw pfError(
        "supplier_freight_unavailable",
        `Printify returned no priced shipping option for ${destinationCountry}`,
      );
    }
    return quotes;
  };

  // ---- balance: NO endpoint in the verified docs ------------------
  adapter.getBalance = async () => {
    throw pfError(
      "supplier_balance_unsupported",
      "Printify's API reference documents no wallet/balance endpoint (the word \"balance\" appears nowhere in the official reference) — balance is unknown, never faked",
    );
  };

  // ---- orders ------------------------------------------------------
  // ⚠️ NO SANDBOX: POST orders.json creates a REAL order in a
  // REAL shop and charges the merchant's stored payment method.
  // Mock-verified ONLY. Never call live without the owner's
  // explicit yes + budget. The order is created pending /
  // on-hold; this adapter NEVER calls send_to_production.
  adapter.createOrder = async ({
    idempotencyKey,
    lines = [],
    destinationCountry,
    currency: orderCurrency = currency,
    shippingCountry,
    shippingProvince,
    shippingCity,
    shippingCustomerName,
    shippingAddress,
    shippingAddress2,
    shippingPostcode,
    shippingTelephone,
    shippingEmail,
    logisticName,
  } = {}) => {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw pfError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    if (!Array.isArray(lines) || lines.length === 0) {
      throw pfError("supplier_order_field_missing", "createOrder needs at least one line");
    }
    if (orderCurrency !== currency) {
      throw pfError(
        "supplier_order_field_missing",
        `Printify orders for this shop price in ${currency}, got currency ${orderCurrency}`,
      );
    }
    const country = destinationCountry ?? shippingCountry;
    for (const [field, value] of [
      ["destinationCountry", country],
      ["shippingCity", shippingCity],
      ["shippingCustomerName", shippingCustomerName],
      ["shippingAddress", shippingAddress],
      ["shippingPostcode", shippingPostcode],
    ]) {
      if (!value) {
        throw pfError("supplier_order_field_missing", `createOrder needs ${field} for a Printify order (never guessed)`);
      }
    }
    // Shipping method: 1 standard, 2 priority, 3 printify
    // express, 4 economy. Default 1 when not provided.
    let shippingMethod = 1;
    if (logisticName) {
      const mapped = PRINTIFY_SHIPPING_METHODS[String(logisticName).toLowerCase()];
      if (mapped === undefined) {
        throw pfError(
          "supplier_printify_shipping_method_unsupported",
          `unknown Printify shipping method ${logisticName} (known: standard, priority, express, printify_express, economy)`,
        );
      }
      shippingMethod = mapped;
    }
    // Availability pre-check per line: POD has no stock count,
    // so the BOOLEAN is_available is the source of truth — an
    // unavailable line refuses the order before any Printify
    // order is created.
    const lineItems = [];
    for (const line of lines) {
      const parsed = parsePrintifyVariantId(line.providerVariantId);
      if (!parsed) {
        throw pfError(
          "supplier_printify_error",
          `cannot parse Printify variant id ${line.providerVariantId} (expected product|variant|blueprint|printProvider)`,
        );
      }
      const product = await getShopProduct(parsed.productId);
      const variant = findProductVariant(product, parsed.variantId);
      if (!variant) {
        throw pfError(
          "supplier_printify_error",
          `Printify product ${parsed.productId} has no variant ${parsed.variantId} — order refused rather than placed blind`,
        );
      }
      if (variant.is_available === false || variant.is_enabled === false) {
        throw pfError(
          "supplier_out_of_stock",
          `Printify variant ${line.providerVariantId} is not available (is_available=${variant.is_available}, is_enabled=${variant.is_enabled}) — POD is made to order, so an unavailable variant cannot be ordered at any quantity`,
        );
      }
      lineItems.push({
        product_id: parsed.productId,
        variant_id: Number(parsed.variantId),
        quantity: line.quantity ?? 1,
      });
    }
    const { first_name, last_name } = splitCustomerName(shippingCustomerName);
    const addressTo = {
      first_name,
      last_name,
      country,
      region: shippingProvince ?? "",
      address1: shippingAddress,
      ...(shippingAddress2 ? { address2: shippingAddress2 } : {}),
      city: shippingCity,
      zip: shippingPostcode,
      ...(shippingEmail ? { email: shippingEmail } : {}),
      ...(shippingTelephone ? { phone: shippingTelephone } : {}),
    };
    let data;
    try {
      data = await pfRequest(`/shops/${shop}/orders.json`, {
        method: "POST",
        body: {
          external_id: idempotencyKey,
          line_items: lineItems,
          shipping_method: shippingMethod,
          send_shipping_notification: false,
          address_to: addressTo,
        },
      });
    } catch (err) {
      // A duplicate external_id is a 409 / code 8503 whose
      // response carries the existing order's id — resolve it
      // and return it (idempotent), never create a second order.
      if (err.code === "supplier_printify_error" && /code 8503/.test(err.message)) {
        const existingId = err.payload?.order?.id ?? null;
        if (existingId) {
          const existingOrder = await getOrder(String(existingId));
          const result = {
            providerOrderId: String(existingOrder.id),
            externalNumber: String(existingOrder.metadata?.shop_order_id ?? idempotencyKey),
            effect: "created",
            status: String(existingOrder.status ?? "pending"),
          };
          orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
          byIdempotency.set(idempotencyKey, result.providerOrderId);
          return supplierOrderResultSchema.parse(result);
        }
        throw pfError(
          "supplier_order_unknown_effect",
          `Printify reports an order already exists for external_id ${idempotencyKey} (409 / code 8503) but the error carried no existing order id — reconcile by listing orders and matching metadata.shop_order_id to ${idempotencyKey} before retrying`,
        );
      }
      // A failure after the request was sent may still have
      // created the order: the effect is UNKNOWN, never FAILED.
      // Reconcile by listing orders and matching
      // metadata.shop_order_id to the external_id before any
      // retry. That includes a network failure mid-send.
      if (err.code === "supplier_printify_unreachable") {
        throw pfError(
          "supplier_order_unknown_effect",
          `Printify createOrder outcome unknown (network failure): ${err.message} — reconcile by listing orders and matching metadata.shop_order_id to ${idempotencyKey} before retrying`,
        );
      }
      throw err;
    }
    if (!data?.id) {
      throw pfError("supplier_printify_error", "Printify createOrder returned no order id");
    }
    const result = {
      providerOrderId: String(data.id),
      externalNumber: String(data.metadata?.shop_order_id ?? idempotencyKey),
      effect: "created",
      status: String(data.status ?? "pending"),
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // Payment has NO API: orders are charged to the merchant's
  // stored payment method at submission. A failed charge is
  // status payment-not-received, retried from the Printify
  // dashboard. Never faked.
  adapter.payOrder = async () => {
    throw pfError(
      "supplier_payment_unsupported",
      "Printify has no payment API — an order is charged to the merchant's stored payment method when it is submitted; a failed charge surfaces as payment-not-received and is retried from the Printify dashboard; payOrder is unsupported, never faked",
    );
  };

  async function getOrder(providerOrderId) {
    let data;
    try {
      data = await pfRequest(`/shops/${shop}/orders/${encodeURIComponent(providerOrderId)}.json`);
    } catch (err) {
      if (err.code === "supplier_printify_error" && /HTTP 404/.test(err.message)) {
        throw pfError("supplier_order_not_found", `no such Printify order in shop ${shop}: ${providerOrderId}`);
      }
      throw err;
    }
    if (!data || typeof data !== "object" || !data.id) {
      throw pfError("supplier_order_not_found", `no such Printify order in shop ${shop}: ${providerOrderId}`);
    }
    return data;
  }

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const order = await getOrder(providerOrderId);
    return { providerOrderId, status: String(order.status ?? "unknown") };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const order = await getOrder(providerOrderId);
    const shipments = order.shipments ?? [];
    // Printify publishes no per-event tracking history — one
    // event per shipment is all the API supports: delivered
    // when delivered_at is set, shipped otherwise.
    return shipments.map((s) => ({
      event: s.delivered_at ? "delivered" : "shipped",
      at: s.delivered_at ?? null,
      providerOrderId,
      trackingNumber: s.number ?? null,
      carrier: s.carrier ?? null,
      trackingUrl: s.url ?? null,
    }));
  };

  // Cancel is accepted only for on-hold / payment-not-received
  // orders (docs). An already-canceled order reports as
  // already cancelled without a cancel call; anything further
  // along is refused by Printify and that error surfaces as-is.
  adapter.cancelOrder = async ({ providerOrderId }) => {
    const order = await getOrder(providerOrderId);
    if (order.status === "canceled") {
      return { providerOrderId, status: "cancelled", alreadyCancelled: true };
    }
    await pfRequest(`/shops/${shop}/orders/${encodeURIComponent(providerOrderId)}/cancel.json`, {
      method: "POST",
      body: {},
    });
    return { providerOrderId, status: "cancelled", alreadyCancelled: false };
  };

  // Disputes go through Support Requests: a refund request for
  // the whole order (all of its line items). The free-text
  // reason is mapped onto Printify's refund-reason enum; an
  // unmappable reason refuses rather than guessing. A reprint
  // request is the sibling endpoint and is NOT mapped here.
  adapter.openDispute = async ({ providerOrderId, reason, printifyReason = null } = {}) => {
    if (!reason || String(reason).trim().length === 0) {
      throw pfError("supplier_order_field_missing", "openDispute needs a reason (it becomes the support request description, max 400 chars)");
    }
    const mapped = printifyReason ?? printifyDisputeReason(reason);
    if (printifyReason && !PRINTIFY_DISPUTE_REASONS.includes(printifyReason)) {
      throw pfError(
        "supplier_printify_dispute_reason_unsupported",
        `unknown Printify refund reason ${printifyReason} (known: ${PRINTIFY_DISPUTE_REASONS.join(", ")})`,
      );
    }
    if (!mapped) {
      throw pfError(
        "supplier_printify_dispute_reason_unsupported",
        `cannot map dispute reason ${JSON.stringify(reason ?? null)} onto a Printify refund reason (known: ${PRINTIFY_DISPUTE_REASONS.join(", ")}) — pass printifyReason with an exact enum value instead of guessing`,
      );
    }
    const order = await getOrder(providerOrderId);
    const lineItems = (order.line_items ?? []).map((item) => ({
      line_item_id: String(item.id),
      quantity: item.quantity ?? 1,
    }));
    if (lineItems.length === 0) {
      throw pfError(
        "supplier_printify_error",
        `Printify order ${providerOrderId} has no line items — a refund support request needs at least one`,
      );
    }
    const data = await pfRequest(
      `/shops/${shop}/orders/${encodeURIComponent(providerOrderId)}/support-requests/refund`,
      {
        method: "POST",
        body: {
          reason: mapped,
          description: String(reason).slice(0, 400),
          line_items: lineItems,
        },
      },
    );
    return {
      providerOrderId,
      status: "opened",
      disputeId: String(data?.id ?? ""),
      type: data?.type ?? "order_refund",
      printifyStatus: data?.status ?? null,
    };
  };

  return adapter;
}
