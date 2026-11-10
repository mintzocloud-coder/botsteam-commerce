// @botsteam-commerce/supplier — Doba adapter (Retailer API v2.0).
//
// Built against the OFFICIAL Doba Retailer API v2.0 material that is
// publicly available, read in full and verified 2026-11-10:
//
// VERIFIED (official Doba sources):
//   - The "Doba Retailer API v2.0" EXISTS: doba.com's own storefront
//     guide (published 2026-03-05, "How to Connect Your Storefront to
//     Doba") calls it a "modern RESTful API" with "custom webhooks,
//     real-time tracking updates, and bespoke inventory management
//     solutions", and says it is the route for custom-built websites
//     and proprietary systems.
//   - AUTH is "industry-standard OAuth 2.0 and encrypted API
//     protocols" using secure tokens (same guide, FAQ Q4) — the
//     dashboard issues an API key + API secret (Account / integration
//     settings; confirmed by the independent WooCommerce setup guide:
//     "API key" + "API secret"; if no API options show, the
//     subscription tier does not include API access or the account is
//     not fully activated).
//   - RATE LIMITS are plan-tiered: "Doba Retailer API Access —
//     3 req/s" on one tier, "5 req/s" on a higher tier (plan feature
//     lists). This adapter throttles to 3 req/s by default (the
//     lowest documented tier).
//   - API ACCESS IS A HIGHER-PLAN FEATURE, not in every
//     subscription; a free/expired account cannot generate usable
//     API credentials.
//   - PLATFORM (doba.com, 2026): 1,000+ verified suppliers, 1.5M+
//     products, ~90% of products in US warehouses, 2–5 day US
//     shipping. Doba is US-focused; prices are USD.
//   - The ORIGINAL Doba API (2011) was XML: the public developer
//     demo was doba.com/developer-demo/20110301/Retailer/List/items
//     ("Send XML API calls"). That XML API is SUPERSEDED by the
//     v2.0 REST API and is NOT used here.
//   - NO Doba MCP exists for seller ops (supplier matrix, 10 Nov
//     2026) — this adapter is built directly against the official
//     API, exactly like CJ.
//
// UNVERIFIED FROM THE PUBLIC MATERIAL — READ THIS BEFORE ANY LIVE USE:
//   Doba publishes NO public endpoint reference: no developer docs
//   site, no OpenAPI spec, no public base URL, no public endpoint
//   paths, no public sandbox/test mode, and no public error-code
//   list could be found in four search rounds (2026-11-10). The
//   Retailer API v2.0 documentation is served inside the Doba
//   account (Account > My Doba > API / developer settings) and is
//   only visible to a logged-in subscriber. Therefore:
//   - EVERY endpoint path in this file (/oauth/token, /v2/products,
//     /v2/inventory, /v2/shipping/quotes, /v2/orders, ...) is the
//     adapter's ASSUMED conventional REST v2.0 shape, NOT a verified
//     Doba path. Each call site is marked UNVERIFIED. The adapter
//     carries `pathsUnverified: true` and `contractOnly: true`.
//   - NO base URL is defaulted: the factory REQUIRES `baseUrl` in
//     options (confirm it from the account's API documentation —
//     no public base URL is published). Guessing one (e.g.
//     api.doba.com) would be fabrication.
//   - NO sandbox is documented publicly. There is no sandbox flag
//     (CJ's isSandbox=1) and no test host (Banggood's apibeta).
//     `sandboxOnly` is therefore FALSE and createOrder is
//     CONTRACT_ONLY: the create_order capability must stay
//     unverified until a live account verifies the order path and
//     the test/live behaviour. The adapter never claims a sandbox
//     exists.
//   - The token-exchange grant (client_credentials with the API key
//     as client_id and the secret as client_secret), the Bearer
//     header, the request/response field names, the inventory and
//     freight-quote shapes, and the cancel path are all ASSUMED
//     from the OAuth 2.0 + REST v2.0 description and must be
//     confirmed against the account docs before any live call.
//   - Payment and disputes: no payment endpoint and no
//     dispute/returns endpoint appear in any public Doba API
//     material, so payOrder and openDispute throw named errors,
//     never fake data. getBalance likewise has no documented
//     endpoint. If the account docs show endpoints for any of
//     these, they are a separate, verified change.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With neither (apiKey + apiSecret) nor accessToken the
// factory throws supplier_adapter_not_configured — never a fake
// adapter. With credentials but no baseUrl it throws the same
// code: the adapter cannot call an API whose host is unknown.
//
// MONEY: integer minor units only. Doba prices are USD decimals;
// conversion uses DECIMAL-STRING parsing (never float math on
// money). A variant with no price from Doba is SKIPPED and recorded
// in adapter.skippedVariants — never priced 0, never guessed.
// Unknowns stay unknown (null + named reason), never zero.
//
// THE CAPABILITY GATE is what makes this safe: every method here
// is reachable in production only through a gated adapter whose
// capability is verified_sandbox or verified_live for the specific
// account. Until the paths above are verified against a real Doba
// account, all thirteen capabilities stay unverified and the gate
// refuses every call. The mocked tests prove the wire shape only.

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

// Doba USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor: "12.34" -> 1234, "7.255" -> 726 (half-up on the
// third decimal), 6.2 -> 620. Returns null when the value carries
// no price at all.
export function dobaUsdToMinor(value) {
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

function parseDays(days) {
  if (days === null || days === undefined || days === "") return null;
  if (typeof days === "number") return Math.max(1, Math.trunc(days));
  const match = String(days).match(/\d+/);
  return match ? Math.max(1, parseInt(match[0], 10)) : null;
}

function parseStock(stock) {
  if (stock === null || stock === undefined || stock === "") return null;
  const n = parseInt(String(stock).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Variant identity: Doba variants are SKUs inside a product, so the
// providerVariantId carries product + sku together, pipe-separated.
export function dobaVariantId(productId, sku) {
  return `${productId}|${sku}`;
}

export function parseDobaVariantId(providerVariantId) {
  const [productId, sku] = String(providerVariantId ?? "").split("|");
  if (!productId || !sku) return null;
  return { productId, sku };
}

// Doba's v2.0 responses are JSON; the envelope shape is UNVERIFIED,
// so reads accept either a bare resource or a { data } wrapper.
function unwrap(payload) {
  if (payload && typeof payload === "object" && "data" in payload) return payload.data ?? null;
  return payload;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createDobaSupplierAdapter(options = {}) {
  const {
    apiKey = null,
    apiSecret = null,
    accessToken: initialAccessToken = null,
    accessTokenExpiresAt = null,
    baseUrl = null,
    fetchImpl = globalThis.fetch,
    // Lowest documented tier is 3 req/s (higher tiers 5 req/s).
    throttleMs = 334,
  } = options;

  if ((!apiKey || !apiSecret) && !initialAccessToken) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Doba adapter needs an apiKey + apiSecret (exchanged for an OAuth 2.0 access token) or an accessToken passed via options — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (!baseUrl) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Doba adapter needs a baseUrl passed via options — Doba publishes no public base URL for the Retailer API v2.0, so it must be confirmed from the Doba account's API documentation (never guessed)",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "Doba adapter needs a fetch implementation");
  }

  let accessToken = initialAccessToken;
  let tokenExpiresAt = accessTokenExpiresAt; // epoch ms, null = unknown (assume valid until Doba says 401)
  let lastRequestAt = 0;
  const orders = new Map(); // providerOrderId -> order result
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId
  // NOTE: pathsUnverified + contractOnly — see the header. Every
  // path below is an ASSUMED REST v2.0 shape until a live Doba
  // account verifies it; all capabilities stay CONTRACT_ONLY.
  const adapter = {
    providerCode: "doba",
    sandboxOnly: false, // NO Doba sandbox is documented publicly — there is no sandbox mode at all
    contractOnly: true,
    pathsUnverified: true,
    skippedVariants: [],
  };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function rawRequest(path, { method = "GET", body = null, auth = true } = {}) {
    await throttle();
    const url = `${baseUrl}${path}`;
    const headers = { "Content-Type": "application/json" };
    if (auth && accessToken) headers.Authorization = `Bearer ${accessToken}`;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_doba_unreachable", `Doba request failed before a response: ${err.message}`);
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
    if (status >= 200 && status < 300 && payload && !payload.error) return unwrap(payload);
    const code = payload?.error?.code ?? payload?.code ?? status;
    const message = payload?.error?.message ?? payload?.message ?? payload?.error ?? `HTTP ${status}`;
    throw supplierError("supplier_doba_error", `Doba ${path} failed (code ${code}): ${message}`);
  }

  // POST /oauth/token — UNVERIFIED path and grant. Doba's public
  // material says only "industry-standard OAuth 2.0": the token
  // endpoint, the client_credentials grant (API key as client_id,
  // API secret as client_secret) and the response shape are
  // assumed and must be confirmed from the account docs.
  async function exchangeAccessToken() {
    if (!apiKey || !apiSecret) {
      throw supplierError(
        "supplier_doba_error",
        "Doba access token expired and no apiKey/apiSecret were passed to re-exchange it (token refresh needs the API credentials)",
      );
    }
    const { status, payload } = await rawRequest("/oauth/token", {
      method: "POST",
      body: { grant_type: "client_credentials", client_id: apiKey, client_secret: apiSecret },
      auth: false,
    });
    const data = checkSuccess(status, payload, "/oauth/token");
    if (!data?.access_token) {
      throw supplierError("supplier_doba_error", "Doba token exchange returned no access_token");
    }
    accessToken = data.access_token;
    const expiresIn = Number(data.expires_in) || 3600;
    // Refresh 60 s early so a token never dies mid-call.
    tokenExpiresAt = Date.now() + Math.max(0, expiresIn - 60) * 1000;
    return accessToken;
  }

  async function ensureAccessToken() {
    if (!accessToken) return exchangeAccessToken();
    if (tokenExpiresAt && Date.now() >= tokenExpiresAt) return exchangeAccessToken();
    return accessToken;
  }

  // One authenticated Doba call, with a single 401 retry:
  // re-exchange the token and retry once.
  async function dobaRequest(path, { method = "GET", body = null, query = null } = {}) {
    await ensureAccessToken();
    const fullPath = query ? `${path}?${new URLSearchParams(query).toString()}` : path;
    let { status, payload } = await rawRequest(fullPath, { method, body });
    if (status === 401) {
      await exchangeAccessToken();
      ({ status, payload } = await rawRequest(fullPath, { method, body }));
    }
    return checkSuccess(status, payload, path);
  }

  function dobaError(code, message) {
    return supplierError(code, message);
  }

  async function getProductDetail(providerProductId) {
    // GET /v2/products/{id} — UNVERIFIED path.
    const data = await dobaRequest(`/v2/products/${encodeURIComponent(providerProductId)}`);
    if (!data) {
      throw dobaError("supplier_product_not_found", `no such Doba product: ${providerProductId}`);
    }
    return data;
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    // GET /v2/categories — UNVERIFIED path (lightweight read used as the health probe).
    await dobaRequest("/v2/categories", { query: { page: "1", size: "1" } });
    return { ok: true, provider: "doba", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", page = 1, size = 20 } = {}) => {
    // GET /v2/products?search= — UNVERIFIED path and query param.
    // Doba's public material does not say whether the v2.0 API
    // supports keyword search; the `search` parameter is assumed
    // and must be confirmed from the account docs.
    const data = await dobaRequest("/v2/products", {
      query: {
        search: String(query ?? ""),
        page: String(page),
        size: String(Math.min(100, Math.max(1, size))),
      },
    });
    const list = data?.products ?? data?.items ?? data?.list ?? [];
    const products = list.map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.id ?? p.product_id ?? p.sku),
        title: p.title ?? p.name ?? String(p.id ?? p.product_id ?? p.sku),
        status: p.status === "inactive" || p.active === false ? "inactive" : "active",
      }),
    );
    return { products, total: data?.total ?? products.length };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const data = await getProductDetail(providerProductId);
    return supplierProductSchema.parse({
      providerProductId: String(data.id ?? data.product_id ?? providerProductId),
      title: data.title ?? data.name ?? String(providerProductId),
      status: data.status === "inactive" || data.active === false ? "inactive" : "active",
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const data = await getProductDetail(providerProductId);
    const rawVariants = data.variants ?? [];
    adapter.skippedVariants = [];
    const variants = [];
    for (const v of rawVariants) {
      const sku = String(v.sku ?? v.variant_sku ?? v.id ?? "");
      const vid = dobaVariantId(providerProductId, sku);
      const priceMinor = dobaUsdToMinor(v.price ?? v.retail_price ?? v.wholesale_price);
      if (priceMinor === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "doba_variant_no_price" });
        continue;
      }
      if (priceMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "doba_variant_negative_price" });
        continue;
      }
      const stock = parseStock(v.stock ?? v.quantity ?? v.inventory);
      if (stock === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "doba_variant_stock_unknown" });
        continue;
      }
      variants.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: String(data.id ?? data.product_id ?? providerProductId),
          sku,
          priceMinor,
          currency: "USD",
          stock,
        }),
      );
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseDobaVariantId(providerVariantId);
      if (!parsed) {
        throw dobaError("supplier_doba_error", `cannot parse Doba variant id ${providerVariantId} (expected product|sku)`);
      }
      // GET /v2/inventory?product_id=&sku= — UNVERIFIED path.
      const data = await dobaRequest("/v2/inventory", {
        query: { product_id: parsed.productId, sku: parsed.sku },
      });
      const stock = parseStock(data?.stock ?? data?.quantity ?? data?.inventory);
      if (stock === null) {
        throw dobaError(
          "supplier_doba_error",
          `Doba stock response for variant ${providerVariantId} carries no stock (unknown, never guessed)`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: stock > 0,
          stock,
          shipsFrom: data?.warehouse ?? data?.warehouse_name ?? data?.ships_from ?? "US",
        }),
      );
    }
    return results;
  };

  adapter.quoteFreight = async ({ destinationCountry, lines = [] } = {}) => {
    // POST /v2/shipping/quotes — UNVERIFIED path. No freight-quote
    // endpoint appears in Doba's public material; the shape is
    // assumed and must be confirmed from the account docs.
    const data = await dobaRequest("/v2/shipping/quotes", {
      method: "POST",
      body: {
        destination_country: destinationCountry,
        items: lines.map(({ providerVariantId, quantity }) => {
          const parsed = parseDobaVariantId(providerVariantId);
          if (!parsed) {
            throw dobaError("supplier_doba_error", `cannot parse Doba variant id ${providerVariantId} (expected product|sku)`);
          }
          return { product_id: parsed.productId, sku: parsed.sku, quantity: quantity ?? 1 };
        }),
      },
    });
    const options = data?.quotes ?? data?.options ?? data?.list ?? [];
    const quotes = [];
    for (const option of options) {
      const costMinor = dobaUsdToMinor(option.cost ?? option.shipping_cost ?? option.price);
      const days = parseDays(option.days ?? option.delivery_days ?? option.estimated_days);
      if (costMinor === null || days === null) continue; // unpriced / undated option: skipped, never zero
      quotes.push(
        supplierFreightQuoteSchema.parse({
          service: option.service ?? option.name ?? option.method ?? "standard",
          costMinor,
          currency: option.currency ?? "USD",
          days,
        }),
      );
    }
    if (quotes.length === 0) {
      throw dobaError("supplier_freight_unavailable", `Doba returned no priced freight option for ${destinationCountry}`);
    }
    return quotes;
  };

  // ---- balance: NO balance endpoint in any public Doba API material --
  adapter.getBalance = async () => {
    throw dobaError(
      "supplier_balance_unsupported",
      "No wallet/balance endpoint appears in Doba's public Retailer API v2.0 material — balance is unknown, never faked",
    );
  };

  // ---- orders (CONTRACT_ONLY — no sandbox, paths UNVERIFIED) -------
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
    logisticName,
  } = {}) => {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw dobaError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    // The idempotency key IS the partner-unique order reference.
    for (const [field, value] of [
      ["shippingProvince", shippingProvince],
      ["shippingCity", shippingCity],
      ["shippingCustomerName", shippingCustomerName],
      ["shippingAddress", shippingAddress],
      ["shippingPostcode", shippingPostcode],
      ["shippingTelephone", shippingTelephone],
    ]) {
      if (!value) {
        throw dobaError("supplier_order_field_missing", `createOrder needs ${field} for a Doba order (never guessed)`);
      }
    }
    if (currency !== "USD") {
      throw dobaError("supplier_order_field_missing", `Doba orders price in USD, got currency ${currency}`);
    }
    // Stock-check every line first: an out-of-stock line refuses
    // the order before any Doba order is created.
    for (const line of lines) {
      const availability = await adapter.getAvailability({ variants: [{ providerVariantId: line.providerVariantId }], destinationCountry });
      if (availability[0].stock < line.quantity) {
        throw dobaError(
          "supplier_out_of_stock",
          `Doba variant ${line.providerVariantId} has ${availability[0].stock} in stock, ${line.quantity} requested`,
        );
      }
    }
    let data;
    try {
      // POST /v2/orders — UNVERIFIED path. There is NO Doba
      // sandbox: until the order path and the live behaviour are
      // verified against a real account, the create_order
      // capability stays CONTRACT_ONLY and the gate refuses this
      // call in production.
      data = await dobaRequest("/v2/orders", {
        method: "POST",
        body: {
          reference: idempotencyKey,
          shipping_country: destinationCountry ?? shippingCountry,
          shipping_province: shippingProvince,
          shipping_city: shippingCity,
          shipping_customer_name: shippingCustomerName,
          shipping_address: shippingAddress,
          ...(shippingAddress2 ? { shipping_address2: shippingAddress2 } : {}),
          shipping_postcode: shippingPostcode,
          shipping_telephone: shippingTelephone,
          ...(logisticName ? { shipping_method: logisticName } : {}),
          currency: "USD",
          items: lines.map(({ providerVariantId, quantity }) => {
            const parsed = parseDobaVariantId(providerVariantId);
            if (!parsed) {
              throw dobaError("supplier_doba_error", `cannot parse Doba variant id ${providerVariantId} (expected product|sku)`);
            }
            return { product_id: parsed.productId, sku: parsed.sku, quantity };
          }),
        },
      });
    } catch (err) {
      // A failure after the request was sent may still have
      // created the Doba order: the effect is UNKNOWN, never FAILED.
      // Reconcile via getOrderStatus before any retry.
      if (err.code === "supplier_doba_unreachable") {
        throw dobaError("supplier_order_unknown_effect", `Doba createOrder outcome unknown (network failure): ${err.message} — reconcile via getOrderStatus before retrying`);
      }
      throw err;
    }
    if (!data?.order_id && !data?.id) {
      throw dobaError("supplier_doba_error", "Doba order creation returned no order id");
    }
    const result = {
      providerOrderId: String(data.order_id ?? data.id),
      externalNumber: String(data.reference ?? idempotencyKey),
      effect: "created",
      status: String(data.status ?? "created"),
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // Payment has NO endpoint in any public Doba API material: Doba
  // orders are paid through the Doba account (dashboard). Never faked.
  adapter.payOrder = async () => {
    throw dobaError(
      "supplier_payment_unsupported",
      "No payment endpoint appears in Doba's public Retailer API v2.0 material — an order is paid through the Doba account; payOrder is unsupported, never faked",
    );
  };

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    // GET /v2/orders/{id} — UNVERIFIED path.
    const data = await dobaRequest(`/v2/orders/${encodeURIComponent(providerOrderId)}`);
    if (!data) throw dobaError("supplier_order_not_found", `no such Doba order: ${providerOrderId}`);
    return { providerOrderId, status: String(data.status ?? "unknown") };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    // GET /v2/orders/{id}/tracking — UNVERIFIED path.
    const data = await dobaRequest(`/v2/orders/${encodeURIComponent(providerOrderId)}/tracking`);
    if (!data) return [];
    const events = data.events ?? data.tracking_events ?? [];
    if (events.length === 0 && !data.tracking_number) return [];
    return events.map((e) => ({
      event: e.event ?? e.status ?? "tracking_update",
      at: e.at ?? e.time ?? e.timestamp ?? null,
      providerOrderId,
      trackingNumber: data.tracking_number ?? data.trackingNumber ?? null,
      carrier: data.carrier ?? null,
      trackingUrl: data.tracking_url ?? data.trackingUrl ?? null,
    }));
  };

  adapter.cancelOrder = async ({ providerOrderId }) => {
    // Only a not-yet-shipped order can be cancelled. An order
    // already CANCELLED reports as already cancelled without a
    // cancel call; anything later-state is refused by Doba and
    // that error surfaces as-is.
    // POST /v2/orders/{id}/cancel — UNVERIFIED path.
    const status = await adapter.getOrderStatus({ providerOrderId });
    if (status.status === "CANCELLED" || status.status === "cancelled") {
      return { providerOrderId, status: "cancelled", alreadyCancelled: true };
    }
    await dobaRequest(`/v2/orders/${encodeURIComponent(providerOrderId)}/cancel`, { method: "POST", body: {} });
    return { providerOrderId, status: "cancelled", alreadyCancelled: false };
  };

  // Returns/disputes go through the Doba dashboard; no
  // dispute/returns endpoint appears in any public Doba API
  // material.
  adapter.openDispute = async () => {
    throw dobaError(
      "supplier_dispute_unsupported",
      "No dispute/returns endpoint appears in Doba's public Retailer API v2.0 material — dispute is unsupported, never faked (raise it from the Doba account instead)",
    );
  };

  return adapter;
}
