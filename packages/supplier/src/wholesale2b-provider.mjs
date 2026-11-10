// @botsteam-commerce/supplier — Wholesale2B adapter (W2B API).
//
// Built against the OFFICIAL Wholesale2B API page at
// https://www.wholesale2b.com/dropship-api-plan.html, read in full
// 2026-11-10. That page is MARKETING COPY ONLY: it describes what
// the API does (product data, real-time inventory sync, automated
// order processing within one business day, intelligent supplier
// routing, tracking via webhooks, returns/cancelation management,
// white-label, 1.5M+ products from 100+ suppliers, unlimited
// orders) but publishes NO endpoint reference — no base URL, no
// auth scheme, no endpoint paths, no request/response shapes, no
// error codes, no rate limits, no sandbox. Wholesale2B publishes
// no public developer docs, no OpenAPI spec and no public API
// reference anywhere that a search on 2026-11-10 could find; the
// API credentials and documentation live inside the paid account
// dashboard. NO official or community Wholesale2B MCP exists
// (searched 2026-11-10; none found) — nothing was forked or
// depended on.
//
// ⚠️  EVERY WIRE DETAIL BELOW IS THEREFORE UNVERIFIED — the base
// URL, the Authorization header, every /v1/ path, every request
// field name and every response shape is a CONVENTIONAL REST
// GUESS, chosen so the adapter has the same thirteen-method shape
// as CJ/Banggood and can be mock-verified today. NOTHING in this
// file has been confirmed against the live Wholesale2B API. Before
// ANY live call, the owner must confirm each path, header and
// field against the dashboard docs issued with the paid plan and
// correct this file; the adapter's `baseUrl` and `authScheme`
// options exist so live verification can do that without a
// rewrite. A live call against the guessed paths is expected to
// fail — that failure is informative, not a bug.
//
// ACCESS GATES (verified, official page + pricing, 2026-11-10):
//   - The W2B API is part of the "Download Product Data" plan:
//     $99.99/month ($899.91/year), CSV/XML/API data feeds for up
//     to 10,000 items (one 2026 review says 20,000 — conflicting
//     third-party claim, unverified). Free signup needs no credit
//     card, but a paid plan is required for API access.
//   - A 3% order-processing fee applies on sales where
//     Wholesale2B handles fulfillment (per a 2026 review).
//   - Orders are processed automatically within ONE BUSINESS DAY
//     and routed to the best supplier by availability/delivery
//     speed; payment runs through the verified account (PayPal /
//     Stripe / Authorize.net).
//   - There is NO documented sandbox or test mode: the official
//     page mentions none, and a third-party feed guide warns that
//     overloading the server risks account suspension/blocking.
//     createOrder is therefore CONTRACT_ONLY (not sandbox-only):
//     the capability gate refuses it until verified, and there is
//     no sandbox in which to verify it — live verification needs
//     a real paid order, which is an owner decision.
//   - Sellers operate in the USA, Canada and UK (per reviews);
//     supplier coverage outside those markets is UNVERIFIED.
//
// AUTH (UNVERIFIED): the official page says only "set up your API
// credentials in your store's backend". This adapter sends one API
// key as `Authorization: Bearer <apiKey>` (or the `authScheme`
// override). The real scheme (header name, token vs key, expiry)
// is unknown until the dashboard docs are read.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With no apiKey the factory throws
// supplier_adapter_not_configured — never a fake adapter.
//
// MONEY: integer minor units only. W2B prices are USD decimals;
// conversion uses DECIMAL-STRING parsing (never float math on
// money). A variant with no price is SKIPPED and recorded in
// adapter.skippedVariants — never priced 0, never guessed.
// Unknowns stay unknown (null + named reason), never zero.
//
// METHODS WITH NO DOCUMENTED API (named error, never fabricated):
//   - getBalance: no wallet/balance endpoint is documented in
//     any public Wholesale2B material -> supplier_balance_unsupported.
//   - payOrder: payment runs through the verified account when
//     the order is placed (PayPal/Stripe/Authorize.net); no
//     standalone pay call is documented -> supplier_payment_unsupported.
//   - quoteFreight: no freight/shipping-rate endpoint is
//     documented anywhere in the public material; shipping cost
//     is unknown, never guessed -> supplier_freight_unsupported.
//     (The demo prices on cost only and records freight unknown.)
//   - cancelOrder / openDispute: the official page CLAIMS
//     "seamless return and cancelation management", but documents
//     no endpoint. Both are implemented against conventional
//     paths, flagged UNVERIFIED, and stay CONTRACT_ONLY until a
//     live account confirms them.
//
// RATE LIMITS: none published. The client throttles to 1 req/s by
// default (throttleMs, injectable — tests pass 0), the same
// conservative default as the CJ adapter. A third-party feed guide
// (2018) warns that hammering the feed server risks suspension —
// do not raise the rate without dashboard docs.
//
// UNVERIFIED FROM THE PUBLIC DOCS (recorded, never assumed):
//   - Base URL, auth header, all /v1/ paths, all request field
//     names, all response envelopes (see ⚠️ above).
//   - Whether a sandbox/test mode exists at all.
//   - Whether order tracking can be polled: the official page
//     says tracking comes back via WEBHOOKS. getTracking here
//     reads the tracking fields off GET /v1/orders/{id}; if the
//     live API has no such fields, tracking is webhook-only and
//     this method must be reworked.
//   - Whether cancel/returns endpoints exist at all (claimed in
//     copy, undocumented in any reference).
//   - The 10,000 vs 20,000 item cap on the data plan.
//   - Per-supplier stock: W2B aggregates 100+ suppliers; the
//     mock shape carries a supplier name per variant/inventory
//     row, which is how shipsFrom is answered. Whether the live
//     feed names the fulfilling supplier per SKU is UNVERIFIED.

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

// ⚠️ UNVERIFIED placeholder host — Wholesale2B publishes no public
// base URL. NEVER call it live until the paid-plan dashboard docs
// confirm the real host. Overridable via options.baseUrl.
export const WHOLESALE2B_BASE_URL = "https://api.wholesale2b.com";

// Wholesale2B USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor / banggoodUsdToMinor: "12.34" -> 1234, "7.255" ->
// 726 (half-up on the third decimal), 6.2 -> 620. Returns null when
// the value carries no price at all.
export function wholesale2bUsdToMinor(value) {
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

// Variant identity: a W2B variant is a product + a variant SKU
// (W2B aggregates 100+ suppliers; the variant SKU is the
// supplier-facing key), pipe-separated like Banggood's composite id.
export function wholesale2bVariantId(productId, variantSku) {
  return `${productId}|${variantSku}`;
}

export function parseWholesale2bVariantId(providerVariantId) {
  const [productId, variantSku] = String(providerVariantId ?? "").split("|");
  if (!productId || !variantSku) return null;
  return { productId, variantSku };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createWholesale2bSupplierAdapter(options = {}) {
  const {
    apiKey = null,
    baseUrl = WHOLESALE2B_BASE_URL,
    authScheme = "Bearer",
    fetchImpl = globalThis.fetch,
    throttleMs = 1000,
  } = options;

  if (!apiKey) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Wholesale2B adapter needs an apiKey passed via options (W2B API credentials from the paid-plan dashboard; resolved by the caller, never read from env/vault by the adapter)",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "Wholesale2B adapter needs a fetch implementation");
  }

  let lastRequestAt = 0;
  const orders = new Map(); // providerOrderId -> order result
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId
  // No sandbox exists in the public docs, so this adapter is NOT
  // sandbox-only: createOrder is CONTRACT_ONLY and the capability
  // gate refuses it until verified (see header).
  const adapter = { providerCode: "wholesale2b", sandboxOnly: false, contractOnly: true, skippedVariants: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function rawRequest(path, { method = "GET", body = null } = {}) {
    await throttle();
    const url = `${baseUrl}${path}`;
    const headers = { "Content-Type": "application/json", Authorization: `${authScheme} ${apiKey}` };
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_wholesale2b_unreachable", `Wholesale2B request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { status: response.status, payload };
  }

  function checkSuccess(status, payload, path) {
    if (status >= 200 && status < 300 && payload && payload.error === undefined) {
      return payload.data ?? payload;
    }
    const code = payload?.error?.code ?? payload?.code ?? status;
    const message = payload?.error?.message ?? payload?.message ?? payload?.msg ?? `HTTP ${status}`;
    throw supplierError("supplier_wholesale2b_error", `Wholesale2B ${path} failed (code ${code}): ${message}`);
  }

  // One authenticated W2B call. ⚠️ All paths are UNVERIFIED
  // conventional REST guesses (see header) — confirm against the
  // paid-plan dashboard docs before any live call.
  async function w2bRequest(path, { method = "GET", body = null } = {}) {
    const { status, payload } = await rawRequest(path, { method, body });
    return checkSuccess(status, payload, path);
  }

  function w2bError(code, message) {
    return supplierError(code, message);
  }

  function productFromRow(p) {
    return supplierProductSchema.parse({
      providerProductId: String(p.id ?? p.product_id ?? p.sku),
      title: p.title ?? p.name ?? String(p.id ?? p.product_id ?? p.sku),
      status: p.status === "inactive" ? "inactive" : "active",
    });
  }

  function variantFromRow(p, productId, row) {
    const vid = wholesale2bVariantId(productId, String(row.sku ?? row.variant_sku ?? row.id));
    const priceMinor = wholesale2bUsdToMinor(row.price ?? row.wholesale_price ?? row.wholesalePrice);
    if (priceMinor === null) {
      adapter.skippedVariants.push({ providerVariantId: vid, reason: "wholesale2b_variant_no_price" });
      return null;
    }
    if (priceMinor < 0) {
      adapter.skippedVariants.push({ providerVariantId: vid, reason: "wholesale2b_variant_negative_price" });
      return null;
    }
    const stockRaw = row.stock ?? row.quantity ?? row.inventory;
    const stock = typeof stockRaw === "number" ? stockRaw : parseInt(String(stockRaw ?? ""), 10);
    if (!Number.isFinite(stock) || stock < 0) {
      adapter.skippedVariants.push({ providerVariantId: vid, reason: "wholesale2b_variant_stock_unknown" });
      return null;
    }
    return supplierVariantSchema.parse({
      providerVariantId: vid,
      providerProductId: String(productId),
      sku: String(row.sku ?? row.variant_sku ?? row.id),
      priceMinor,
      currency: "USD",
      stock,
    });
  }

  async function getProductRow(providerProductId) {
    const data = await w2bRequest(`/v1/products/${encodeURIComponent(providerProductId)}`);
    const row = data?.product ?? data;
    if (!row || (typeof row === "object" && Object.keys(row).length === 0)) {
      throw w2bError("supplier_product_not_found", `no such Wholesale2B product: ${providerProductId}`);
    }
    return row;
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    await w2bRequest("/v1/products?per_page=1");
    return { ok: true, provider: "wholesale2b", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", categoryId = null, page = 1, size = 20 } = {}) => {
    const params = new URLSearchParams({
      page: String(page),
      per_page: String(Math.min(100, Math.max(1, size))),
    });
    if (query) params.set("search", String(query));
    if (categoryId) params.set("category", String(categoryId));
    const data = await w2bRequest(`/v1/products?${params.toString()}`);
    const list = Array.isArray(data) ? data : (data?.products ?? data?.list ?? []);
    const products = list.map((p) => productFromRow(p));
    return { products, total: data?.total ?? products.length };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const row = await getProductRow(providerProductId);
    return productFromRow(row);
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const data = await w2bRequest(`/v1/products/${encodeURIComponent(providerProductId)}/variants`);
    const rows = Array.isArray(data) ? data : (data?.variants ?? data?.list ?? []);
    adapter.skippedVariants = [];
    const variants = [];
    for (const row of rows) {
      const variant = variantFromRow(null, providerProductId, row);
      if (variant) variants.push(variant);
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseWholesale2bVariantId(providerVariantId);
      if (!parsed) {
        throw w2bError("supplier_wholesale2b_error", `cannot parse Wholesale2B variant id ${providerVariantId} (expected productId|variantSku)`);
      }
      const data = await w2bRequest(
        `/v1/inventory?${new URLSearchParams({ product_id: parsed.productId, variant_sku: parsed.variantSku }).toString()}`,
      );
      const rows = Array.isArray(data) ? data : (data?.inventory ?? data?.list ?? []);
      const row = rows[0] ?? data;
      const stockRaw = row?.stock ?? row?.quantity ?? row?.inventory;
      const stock = typeof stockRaw === "number" ? stockRaw : parseInt(String(stockRaw ?? ""), 10);
      if (!Number.isFinite(stock) || stock < 0) {
        throw w2bError(
          "supplier_wholesale2b_error",
          `Wholesale2B stock for variant ${providerVariantId} is unknown (no inventory figure in the response) — unknown, never guessed`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: stock > 0,
          stock,
          shipsFrom: row?.supplier_name ?? row?.supplier ?? "Wholesale2B",
        }),
      );
    }
    return results;
  };

  // ---- freight: NO freight-rate endpoint is documented ----------
  adapter.quoteFreight = async () => {
    throw w2bError(
      "supplier_freight_unsupported",
      "Wholesale2B documents no freight/shipping-rate endpoint in any public material — shipping cost is unknown, never guessed (price on product cost only until the dashboard docs confirm a freight call)",
    );
  };

  // ---- balance: NO wallet/balance endpoint is documented -------
  adapter.getBalance = async () => {
    throw w2bError(
      "supplier_balance_unsupported",
      "Wholesale2B documents no wallet/balance endpoint in any public material — balance is unknown, never faked",
    );
  };

  // ---- orders (CONTRACT_ONLY — no sandbox exists) --------------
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
      throw w2bError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    // The idempotency key IS the partner-unique client reference.
    for (const [field, value] of [
      ["shippingProvince", shippingProvince],
      ["shippingCity", shippingCity],
      ["shippingCustomerName", shippingCustomerName],
      ["shippingAddress", shippingAddress],
      ["shippingPostcode", shippingPostcode],
      ["shippingTelephone", shippingTelephone],
    ]) {
      if (!value) {
        throw w2bError("supplier_order_field_missing", `createOrder needs ${field} for a Wholesale2B order (never guessed)`);
      }
    }
    if (currency !== "USD") {
      throw w2bError("supplier_order_field_missing", `Wholesale2B orders price in USD, got currency ${currency}`);
    }
    // Stock-check every line first: an out-of-stock line refuses
    // the order before any Wholesale2B order is created.
    for (const line of lines) {
      const availability = await adapter.getAvailability({ variants: [{ providerVariantId: line.providerVariantId }], destinationCountry });
      if (availability[0].stock < line.quantity) {
        throw w2bError(
          "supplier_out_of_stock",
          `Wholesale2B variant ${line.providerVariantId} has ${availability[0].stock} in stock, ${line.quantity} requested`,
        );
      }
    }
    let data;
    try {
      data = await w2bRequest("/v1/orders", {
        method: "POST",
        body: {
          client_reference: idempotencyKey,
          shipping_country: destinationCountry ?? shippingCountry,
          shipping_province: shippingProvince,
          shipping_city: shippingCity,
          shipping_name: shippingCustomerName,
          shipping_address: shippingAddress,
          ...(shippingAddress2 ? { shipping_address2: shippingAddress2 } : {}),
          shipping_postcode: shippingPostcode,
          shipping_telephone: shippingTelephone,
          currency: "USD",
          lines: lines.map(({ providerVariantId, quantity }) => {
            const parsed = parseWholesale2bVariantId(providerVariantId);
            if (!parsed) {
              throw w2bError("supplier_wholesale2b_error", `cannot parse Wholesale2B variant id ${providerVariantId} (expected productId|variantSku)`);
            }
            return { product_id: parsed.productId, variant_sku: parsed.variantSku, quantity };
          }),
        },
      });
    } catch (err) {
      // A failure after the request was sent may still have
      // created the Wholesale2B order: the effect is UNKNOWN,
      // never FAILED. Reconcile via getOrderStatus before any retry.
      if (err.code === "supplier_wholesale2b_unreachable") {
        throw w2bError("supplier_order_unknown_effect", `Wholesale2B createOrder outcome unknown (network failure): ${err.message} — reconcile via getOrderStatus before retrying`);
      }
      throw err;
    }
    const orderRow = data?.order ?? data;
    const providerOrderId = orderRow?.id ?? orderRow?.order_id;
    if (!providerOrderId) {
      throw w2bError("supplier_wholesale2b_error", "Wholesale2B createOrder returned no order id");
    }
    const result = {
      providerOrderId: String(providerOrderId),
      externalNumber: String(orderRow?.client_reference ?? idempotencyKey),
      effect: "created",
      status: String(orderRow?.status ?? "created"),
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // Payment runs through the verified account when the order is
  // placed (PayPal / Stripe / Authorize.net); no standalone pay
  // call is documented. Never faked.
  adapter.payOrder = async () => {
    throw w2bError(
      "supplier_payment_unsupported",
      "Wholesale2B has no standalone payment API — orders are paid through the verified account (PayPal / Stripe / Authorize.net) when placed; payOrder is unsupported, never faked",
    );
  };

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const data = await w2bRequest(`/v1/orders/${encodeURIComponent(providerOrderId)}`);
    const row = data?.order ?? data;
    if (!row || (typeof row === "object" && Object.keys(row).length === 0)) {
      throw w2bError("supplier_order_not_found", `no such Wholesale2B order: ${providerOrderId}`);
    }
    return { providerOrderId, status: String(row.status ?? "unknown") };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    // ⚠️ UNVERIFIED: the official page says tracking comes back via
    // webhooks. This reads the tracking fields off the order
    // payload; if the live API carries no such fields, tracking is
    // webhook-only and this method must be reworked.
    const data = await w2bRequest(`/v1/orders/${encodeURIComponent(providerOrderId)}`);
    const row = data?.order ?? data;
    if (!row || (typeof row === "object" && Object.keys(row).length === 0)) {
      throw w2bError("supplier_order_not_found", `no such Wholesale2B order: ${providerOrderId}`);
    }
    if (!row.tracking_number) return [];
    const events = row.tracking_events ?? [];
    if (events.length === 0) {
      return [
        {
          event: "tracking_available",
          at: row.shipped_at ?? row.updated_at ?? null,
          providerOrderId,
          trackingNumber: row.tracking_number,
          carrier: row.carrier ?? null,
          trackingUrl: row.tracking_url ?? null,
        },
      ];
    }
    return events.map((e) => ({
      event: e.event ?? e.status ?? "tracking_update",
      at: e.at ?? e.time ?? e.created_at ?? null,
      providerOrderId,
      trackingNumber: row.tracking_number,
      carrier: e.carrier ?? row.carrier ?? null,
      trackingUrl: e.tracking_url ?? row.tracking_url ?? null,
    }));
  };

  // The official page CLAIMS cancelation management but documents
  // no endpoint — this conventional path is UNVERIFIED (see header).
  adapter.cancelOrder = async ({ providerOrderId }) => {
    const status = await adapter.getOrderStatus({ providerOrderId });
    if (status.status === "cancelled" || status.status === "canceled") {
      return { providerOrderId, status: "cancelled", alreadyCancelled: true };
    }
    await w2bRequest(`/v1/orders/${encodeURIComponent(providerOrderId)}/cancel`, { method: "POST", body: {} });
    return { providerOrderId, status: "cancelled", alreadyCancelled: false };
  };

  // The official page CLAIMS returns management but documents no
  // endpoint — this conventional path is UNVERIFIED (see header).
  adapter.openDispute = async ({ providerOrderId, reason }) => {
    const data = await w2bRequest(`/v1/orders/${encodeURIComponent(providerOrderId)}/returns`, {
      method: "POST",
      body: { reason: reason ?? "return requested" },
    });
    const row = data?.return ?? data;
    return {
      disputeId: String(row?.id ?? row?.return_id ?? `W2B-RETURN-${providerOrderId}`),
      providerOrderId,
      status: String(row?.status ?? "opened"),
    };
  };

  return adapter;
}
