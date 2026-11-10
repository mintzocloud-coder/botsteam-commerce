// @botsteam-commerce/commerce-core — Walmart Marketplace client (API v3).
//
// Built against the official Walmart Marketplace API docs at
// developer.walmart.com, checked 2026-11-10:
//   - Auth: https://developer.walmart.com/us-marketplace/docs/authentication-authorization
//     OAuth 2.0 client credentials: POST /v3/token with Basic
//     base64(clientId:clientSecret), grant_type=client_credentials.
//     Access token 15 min (900 s); refresh token 1 year. Every business
//     call carries WM_SEC.ACCESS_TOKEN + WM_SVC.NAME ("Walmart
//     Marketplace") + WM_QOS.CORRELATION_ID (a UUID).
//   - First call / errors / throttling:
//     https://developer.walmart.com/global-marketplace/docs/api-integration-usage
//     Sandbox https://sandbox.walmartapis.com, production
//     https://marketplace.walmartapis.com. 429 on throttling with
//     x-current-token-count / X-Next-Replenishment-Time headers;
//     exponential backoff with jitter; bulk changes via feeds.
//   - Rate limits:
//     https://developer.walmart.com/us-marketplace/docs/rate-limiting
//     (updated 2026-11-06). Defaults used below, per API.
//   - Price (single item): PUT /v3/price, 100/hour; body
//     { sku, pricing: [{ currentPriceType, currentPrice: { currency,
//     amount } }] } — per the official "Update pricing for a single
//     item" guide. Promo price is the same endpoint with ?promo=true.
//   - Inventory (single item): PUT /v3/inventory, 200/min; body
//     { sku, quantity: { unit, amount }, ... } — per the official
//     "Update inventory" guide. GET /v3/inventory?sku=... 200/min.
//   - Items: GET /v3/items 300/min (60/min with query params),
//     GET /v3/items/{id} 900/min; bulk create/update via the MP_ITEM
//     feed (POST /v3/feeds?feedType=MP_ITEM, 10/hour, 25 MB).
//   - Orders: GET /v3/orders 5000/min, GET /v3/orders/{id} 5000/min;
//     acknowledge / ship / refund / cancel 60/min each.
//   - Returns: GET /v3/returns 50/min, POST /v3/returns/{id}/refund
//     60/min.
//   - Feeds: POST /v3/feeds?feedType=... (item 10/hour 25 MB, price
//     10/hour 10 MB, inventory 10/hour 5 MB, promo 6/day 10 MB);
//     GET /v3/feeds/{feedId} 5000/min (shared with GET /v3/feeds).
//   - Reports (settlement data, read-only): GET
//     /v3/report/reconreport/reconFile 100/min, GET
//     /v3/report/payment/statement 15/min.
//   - Ads: Sponsored Products (SEM) API exists
//     (/v3/advertising/sem/campaigns 5/min, billing history 10/min)
//     but is NOT covered by this client — no sandbox coverage for ads
//     was verified in the public docs, and ads need a separate ad
//     account. Same for WFS (/v3/fulfillment/*, /v3/wfs/*) — separate
//     surface, out of scope.
//
// MOCK-VERIFIED ONLY: no live call has ever been made with this
// client. It is sandbox-first by construction (default base URL is
// the sandbox; the production host is refused unless the caller
// passes allowProduction: true explicitly). Live sandbox
// verification is BLOCKED_EXTERNAL on the owner: an approved
// Walmart Marketplace seller account + sandbox client ID/secret
// from the Developer Portal (Seller Center credentials → API Keys
// → Sandbox Keys tab). The registry
// (marketplace-connectors.mjs) records every Walmart capability as
// sandbox/planned — never connected/verified.
//
// CREDENTIALS: the client NEVER reads env or the vault. Callers
// pass clientId/clientSecret (or a pre-obtained accessToken) via
// options; vault refs are resolved by the caller. With neither,
// the factory throws walmart_not_configured — never a fake client.
//
// MONEY: integer minor units only. Walmart prices are USD decimals;
// conversion uses DECIMAL-STRING parsing (never float math on
// money). A price that cannot be parsed is null / refused — never
// 0, never guessed. updatePrice refuses priceMinor <= 0.
//
// SHAPES NOT VERIFIED END-TO-END (passthrough, never fabricated):
//   - getPrice: no standalone GET price endpoint was verified in the
//     public docs — price is read from item list/detail responses
//     (listItems carries priceMinor when the API returns a price).
//   - shipOrder / refundOrder / refundReturn: the orderShipment /
//     orderRefund bodies are caller-supplied objects, passed through
//     verbatim per the Orders/Returns API reference. This client does
//     not invent their inner fields.
//   - getReconReport: the recon endpoint returns a file; the payload
//     is passed through as-is (parsed JSON when the response is
//     JSON, otherwise { contentType, text }).
//   - currentPriceType for updatePrice defaults to "BASE" and is
//     caller-overridable ("REDUCED" / "CLEARANCE" per the official
//     price guide); the enum was not live-verified.
//   - acknowledgeOrder builds { orderLines: [{ lineNumber,
//     orderLineStatuses: [{ status: "Acknowledged" }] }] } from the
//     caller's line numbers, per the Orders API reference —
//     mock-verified only.
//
// RATE LIMITS: the client throttles to 1 req/s by default
// (throttleMs, injectable / overridable — tests pass 0). That is a
// floor, not a guarantee: feed submits are 10/hour and single-item
// price writes 100/hour, so callers must batch bulk work through
// submitFeed and respect 429s (surfaced as walmart_rate_limited,
// never retried silently).
//
// DEPRECATED, NOT USED: Delegated Access (per-seller API keys) —
// new keys can no longer be created and existing keys stop working
// 2027-04-30. This client implements OAuth 2.0 only.
// MLMQ (Multi-Line Multi-Quantity) is a live migration in the
// Orders/Returns/Refunds APIs (2026-10-29 guide): order-line
// shapes may change; re-check the reference before live use.

import { randomUUID } from "node:crypto";

export const WM_SANDBOX_BASE_URL = "https://sandbox.walmartapis.com";
export const WM_PRODUCTION_BASE_URL = "https://marketplace.walmartapis.com";
export const WM_SERVICE_NAME = "Walmart Marketplace";

// Walmart USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). "12.34" -> 1234,
// "7.255" -> 726 (half-up on the third decimal), 6.2 -> 620.
// Returns null when the value carries no price at all.
export function walmartUsdToMinor(value) {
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

// Integer minor units -> Walmart USD decimal string, by integer
// math only (never float math on money). 1234 -> "12.34",
// 100 -> "1.00", 5 -> "0.05". Throws on non-integer input.
export function walmartMinorToUsd(minor) {
  if (!Number.isInteger(minor)) {
    throw walmartError("walmart_invalid_price", `priceMinor must be an integer, got ${String(minor)}`);
  }
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const dollars = Math.trunc(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}${dollars}.${cents}`;
}

function walmartError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createWalmartMarketplaceClient(options = {}) {
  const {
    clientId = null,
    clientSecret = null,
    accessToken: initialAccessToken = null,
    baseUrl = WM_SANDBOX_BASE_URL,
    allowProduction = false,
    fetchImpl = globalThis.fetch,
    throttleMs = 1000,
  } = options;

  if (!clientId && !clientSecret && !initialAccessToken) {
    throw walmartError(
      "walmart_not_configured",
      "Walmart client needs a clientId + clientSecret (exchanged for an access token) or a pre-obtained accessToken passed via options — credentials are resolved by the caller, never read from env/vault by the client",
    );
  }
  if ((clientId && !clientSecret) || (!clientId && clientSecret)) {
    throw walmartError(
      "walmart_not_configured",
      "Walmart OAuth 2.0 needs both clientId and clientSecret (or a pre-obtained accessToken instead)",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw walmartError("walmart_not_configured", "Walmart client needs a fetch implementation");
  }
  const normalizedBase = String(baseUrl).replace(/\/+$/, "");
  if (normalizedBase === WM_PRODUCTION_BASE_URL && !allowProduction) {
    throw walmartError(
      "walmart_production_not_allowed",
      "Walmart client defaults to the sandbox (sandbox.walmartapis.com); production needs allowProduction: true passed explicitly by the caller — live production is a separate, owner-authorized step",
    );
  }

  let accessToken = initialAccessToken;
  let accessTokenExpiresAt = 0; // epoch ms; 0 = unknown / treat as valid until a 401
  let lastRequestAt = 0;
  const client = { provider: "walmart", sandboxOnly: !allowProduction, baseUrl: normalizedBase };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function rawFetch(url, { method = "GET", headers = {}, body = undefined } = {}) {
    await throttle();
    let response;
    try {
      response = await fetchImpl(url, { method, headers, body });
    } catch (err) {
      throw walmartError("walmart_unreachable", `Walmart request failed before a response: ${err.message}`);
    }
    return response;
  }

  function parseBodyText(text) {
    if (text === null || text === undefined || text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // Exchange client credentials for an access token (POST /v3/token).
  // Response: { access_token, token_type, expires_in, refresh_token }.
  // expires_in is 900 s per the official docs; trust the response
  // when present, fall back to 900.
  async function exchangeAccessToken() {
    if (!clientId || !clientSecret) {
      throw walmartError(
        "walmart_not_configured",
        "No clientId/clientSecret to exchange for an access token — pass credentials or a pre-obtained accessToken",
      );
    }
    const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
    const response = await rawFetch(`${normalizedBase}/v3/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "WM_QOS.CORRELATION_ID": randomUUID(),
        "WM_SVC.NAME": WM_SERVICE_NAME,
      },
      body: "grant_type=client_credentials",
    });
    const text = await response.text().catch(() => "");
    const payload = parseBodyText(text);
    if (response.status !== 200 || !payload?.access_token) {
      const detail = payload?.error_description ?? payload?.error ?? `HTTP ${response.status}`;
      throw walmartError("walmart_auth_failed", `Walmart token exchange failed: ${detail}`);
    }
    accessToken = payload.access_token;
    const expiresIn = Number(payload.expires_in) || 900;
    accessTokenExpiresAt = Date.now() + Math.max(60, expiresIn - 30) * 1000; // 30 s safety margin
    return accessToken;
  }

  async function ensureAccessToken() {
    if (accessToken && (accessTokenExpiresAt === 0 || Date.now() < accessTokenExpiresAt)) return accessToken;
    return exchangeAccessToken();
  }

  // One authenticated Walmart call, with a single 401 retry: refresh
  // the token (re-exchange the client credentials) and retry once.
  // 429 is surfaced as walmart_rate_limited (never retried silently).
  async function wmRequest(path, { method = "GET", body = null, query = null } = {}) {
    await ensureAccessToken();
    const fullPath = query ? `${path}?${new URLSearchParams(query).toString()}` : path;
    const doCall = async (token) => {
      const response = await rawFetch(`${normalizedBase}${fullPath}`, {
        method,
        headers: {
          "WM_SEC.ACCESS_TOKEN": token,
          "WM_SVC.NAME": WM_SERVICE_NAME,
          "WM_QOS.CORRELATION_ID": randomUUID(),
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: body === null ? undefined : JSON.stringify(body),
      });
      const text = await response.text().catch(() => "");
      return { status: response.status, payload: parseBodyText(text), rawText: text, contentType: response.headers?.get?.("content-type") ?? null };
    };
    let result = await doCall(accessToken);
    if (result.status === 401) {
      accessToken = null;
      accessTokenExpiresAt = 0;
      if (clientId && clientSecret) {
        await exchangeAccessToken();
        result = await doCall(accessToken);
      }
    }
    if (result.status === 401) {
      throw walmartError("walmart_unauthorized", `Walmart ${path} failed: unauthorized (401) even after a token refresh — check the environment keys match the base URL (sandbox vs production)`);
    }
    if (result.status === 429) {
      throw walmartError(
        "walmart_rate_limited",
        `Walmart ${path} throttled (429): respect x-current-token-count / X-Next-Replenishment-Time and back off with jitter — bulk work goes through feeds, not single-item calls`,
      );
    }
    if (result.status === 404) {
      return { notFound: true, status: 404, payload: result.payload };
    }
    if (result.status < 200 || result.status >= 300) {
      const detail = result.payload?.message ?? result.payload?.error ?? result.payload?.errors?.[0]?.description ?? `HTTP ${result.status}`;
      throw walmartError("walmart_error", `Walmart ${path} failed (HTTP ${result.status}): ${detail}`);
    }
    return result;
  }

  function requireSku(sku, method) {
    if (typeof sku !== "string" || sku.length === 0) {
      throw walmartError("walmart_sku_required", `${method} needs a non-empty sku (Walmart addresses items by seller sku)`);
    }
    return sku;
  }

  // ---- health --------------------------------------------------
  client.health = async () => {
    const started = Date.now();
    await wmRequest("/v3/utilities/apiStatus");
    return { ok: true, provider: "walmart", latencyMs: Date.now() - started };
  };

  // ---- items ---------------------------------------------------
  // GET /v3/items — the response carries items with (among others)
  // sku, productName and price. priceMinor is null when the API
  // returns no price for an item — never 0, never guessed.
  client.listItems = async ({ limit = 20, offset = 0, lifecycleStatus = null } = {}) => {
    const query = { limit: String(Math.min(100, Math.max(1, limit))), offset: String(Math.max(0, offset)) };
    if (lifecycleStatus) query.lifecycleStatus = lifecycleStatus;
    const { payload } = await wmRequest("/v3/items", { query });
    const rawItems = payload?.ItemResponse ?? payload?.items ?? [];
    const items = rawItems.map((item) => {
      const priceRaw = item.price?.amount ?? item.price ?? item.currentPrice?.amount ?? null;
      return {
        sku: String(item.sku ?? item.SKU ?? ""),
        title: item.productName ?? item.title ?? String(item.sku ?? ""),
        priceMinor: walmartUsdToMinor(priceRaw),
        currency: item.price?.currency ?? item.currentPrice?.currency ?? "USD",
        lifecycleStatus: item.lifecycleStatus ?? item.status ?? null,
        wpid: item.wpid ?? null,
      };
    });
    return { items, total: payload?.totalItems ?? payload?.total ?? items.length };
  };

  client.getItem = async ({ sku }) => {
    requireSku(sku, "getItem");
    const { notFound, payload } = await wmRequest(`/v3/items/${encodeURIComponent(sku)}`);
    if (notFound || !payload) {
      throw walmartError("walmart_item_not_found", `no such Walmart item: ${sku}`);
    }
    const data = payload?.ItemResponse?.[0] ?? payload?.item ?? payload;
    const priceRaw = data.price?.amount ?? data.price ?? data.currentPrice?.amount ?? null;
    return {
      sku: String(data.sku ?? sku),
      title: data.productName ?? data.title ?? String(sku),
      priceMinor: walmartUsdToMinor(priceRaw),
      currency: data.price?.currency ?? data.currentPrice?.currency ?? "USD",
      lifecycleStatus: data.lifecycleStatus ?? data.status ?? null,
      wpid: data.wpid ?? null,
    };
  };

  // ---- inventory -----------------------------------------------
  // GET /v3/inventory?sku=... — quantity is per ship node; the
  // response shape is passed through field-by-field, and a missing
  // quantity is unknown (null), never 0.
  client.getInventory = async ({ sku }) => {
    requireSku(sku, "getInventory");
    const { notFound, payload } = await wmRequest("/v3/inventory", { query: { sku } });
    if (notFound || !payload) {
      throw walmartError("walmart_item_not_found", `no such Walmart inventory record: ${sku}`);
    }
    const entry = payload?.inventory ?? payload;
    const quantity = entry.quantity?.amount ?? entry.quantity ?? entry.amount ?? null;
    return {
      sku: String(entry.sku ?? sku),
      quantity: typeof quantity === "number" ? quantity : null,
      unit: entry.quantity?.unit ?? entry.unit ?? null,
      shipNode: entry.shipNode ?? entry.fulfillmentNode ?? null,
      availableDate: entry.availableDate ?? entry.inventoryAvailableDate ?? null,
    };
  };

  // PUT /v3/inventory — { sku, quantity: { unit: "EACH", amount } }.
  // 200/min; for volume use the inventory feed, not this call.
  client.updateInventory = async ({ sku, quantity, unit = "EACH", shipNode = null } = {}) => {
    requireSku(sku, "updateInventory");
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw walmartError("walmart_invalid_quantity", `updateInventory needs a non-negative integer quantity, got ${String(quantity)}`);
    }
    const body = { sku, quantity: { unit, amount: quantity } };
    if (shipNode) body.shipNode = shipNode;
    const { payload } = await wmRequest("/v3/inventory", { method: "PUT", body });
    return {
      sku,
      quantity,
      unit,
      acknowledged: true,
      response: payload ?? null,
    };
  };

  // ---- pricing ---------------------------------------------------
  // PUT /v3/price — { sku, pricing: [{ currentPriceType,
  // currentPrice: { currency, amount } }] }. 100/hour; for volume
  // use the PRICE_AND_PROMOTION feed. No standalone GET price
  // endpoint was verified — read prices via listItems/getItem.
  client.updatePrice = async ({ sku, priceMinor, currency = "USD", currentPriceType = "BASE" } = {}) => {
    requireSku(sku, "updatePrice");
    if (!Number.isInteger(priceMinor) || priceMinor <= 0) {
      throw walmartError("walmart_invalid_price", `updatePrice needs a positive integer priceMinor, got ${String(priceMinor)} — a price is never 0 or guessed`);
    }
    const body = {
      sku,
      pricing: [
        {
          currentPriceType,
          currentPrice: { currency, amount: walmartMinorToUsd(priceMinor) },
        },
      ],
    };
    const { payload } = await wmRequest("/v3/price", { method: "PUT", body });
    return { sku, priceMinor, currency, currentPriceType, acknowledged: true, response: payload ?? null };
  };

  // ---- orders ----------------------------------------------------
  client.listOrders = async ({ status = null, createdStartDate = null, createdEndDate = null, limit = 20 } = {}) => {
    const query = { limit: String(Math.min(100, Math.max(1, limit))) };
    if (status) query.status = status;
    if (createdStartDate) query.createdStartDate = createdStartDate;
    if (createdEndDate) query.createdEndDate = createdEndDate;
    const { payload } = await wmRequest("/v3/orders", { query });
    const rawOrders = payload?.list?.elements?.order ?? payload?.orders ?? [];
    return {
      orders: rawOrders.map((o) => ({
        purchaseOrderId: String(o.purchaseOrderId ?? o.orderId ?? ""),
        customerOrderId: o.customerOrderId ?? null,
        status: o.orderStatus ?? o.status ?? null,
        orderDate: o.orderDate ?? null,
        lines: o.orderLines?.orderLine ?? o.lines ?? [],
      })),
      total: payload?.list?.meta?.totalCount ?? rawOrders.length,
    };
  };

  client.getOrder = async ({ purchaseOrderId }) => {
    if (!purchaseOrderId) throw walmartError("walmart_order_required", "getOrder needs a purchaseOrderId");
    const { notFound, payload } = await wmRequest(`/v3/orders/${encodeURIComponent(purchaseOrderId)}`);
    if (notFound || !payload) {
      throw walmartError("walmart_order_not_found", `no such Walmart order: ${purchaseOrderId}`);
    }
    const data = payload?.order ?? payload;
    return {
      purchaseOrderId: String(data.purchaseOrderId ?? purchaseOrderId),
      customerOrderId: data.customerOrderId ?? null,
      status: data.orderStatus ?? data.status ?? null,
      orderDate: data.orderDate ?? null,
      lines: data.orderLines?.orderLine ?? data.lines ?? [],
    };
  };

  // POST /v3/orders/{id}/acknowledge — body built from the caller's
  // line numbers, per the Orders API reference (mock-verified only).
  client.acknowledgeOrder = async ({ purchaseOrderId, lineNumbers = [] } = {}) => {
    if (!purchaseOrderId) throw walmartError("walmart_order_required", "acknowledgeOrder needs a purchaseOrderId");
    if (!Array.isArray(lineNumbers) || lineNumbers.length === 0) {
      throw walmartError("walmart_order_required", "acknowledgeOrder needs at least one lineNumber — lines are never guessed");
    }
    const body = {
      orderLines: lineNumbers.map((lineNumber) => ({
        lineNumber: String(lineNumber),
        orderLineStatuses: [{ status: "Acknowledged" }],
      })),
    };
    const { payload } = await wmRequest(`/v3/orders/${encodeURIComponent(purchaseOrderId)}/acknowledge`, {
      method: "POST",
      body,
    });
    return { purchaseOrderId, acknowledged: true, response: payload ?? null };
  };

  // POST /v3/orders/{id}/shipping — the orderShipment object is
  // caller-supplied and passed through verbatim (per the Orders API
  // reference); this client does not invent its inner fields.
  client.shipOrder = async ({ purchaseOrderId, orderShipment } = {}) => {
    if (!purchaseOrderId) throw walmartError("walmart_order_required", "shipOrder needs a purchaseOrderId");
    if (!orderShipment || typeof orderShipment !== "object") {
      throw walmartError("walmart_order_required", "shipOrder needs an orderShipment object (per the Orders API reference) — shipment details are never guessed");
    }
    const { payload } = await wmRequest(`/v3/orders/${encodeURIComponent(purchaseOrderId)}/shipping`, {
      method: "POST",
      body: { orderShipment },
    });
    return { purchaseOrderId, shipped: true, response: payload ?? null };
  };

  // POST /v3/orders/{id}/refund — the orderRefund object is
  // caller-supplied and passed through verbatim.
  client.refundOrder = async ({ purchaseOrderId, orderRefund } = {}) => {
    if (!purchaseOrderId) throw walmartError("walmart_order_required", "refundOrder needs a purchaseOrderId");
    if (!orderRefund || typeof orderRefund !== "object") {
      throw walmartError("walmart_order_required", "refundOrder needs an orderRefund object (per the Orders API reference) — refund details are never guessed");
    }
    const { payload } = await wmRequest(`/v3/orders/${encodeURIComponent(purchaseOrderId)}/refund`, {
      method: "POST",
      body: { orderRefund },
    });
    return { purchaseOrderId, refunded: true, response: payload ?? null };
  };

  // ---- returns ---------------------------------------------------
  client.listReturns = async ({ status = null, returnOrderId = null } = {}) => {
    const query = {};
    if (status) query.status = status;
    if (returnOrderId) query.returnOrderId = returnOrderId;
    const { payload } = await wmRequest("/v3/returns", { query });
    const raw = payload?.returns ?? payload?.list ?? [];
    return { returns: Array.isArray(raw) ? raw : [], total: Array.isArray(raw) ? raw.length : 0 };
  };

  // POST /v3/returns/{id}/refund — the refund body is
  // caller-supplied and passed through verbatim.
  client.refundReturn = async ({ returnOrderId, refund } = {}) => {
    if (!returnOrderId) throw walmartError("walmart_return_required", "refundReturn needs a returnOrderId");
    if (!refund || typeof refund !== "object") {
      throw walmartError("walmart_return_required", "refundReturn needs a refund object (per the Returns API reference) — refund details are never guessed");
    }
    const { payload } = await wmRequest(`/v3/returns/${encodeURIComponent(returnOrderId)}/refund`, {
      method: "POST",
      body: refund,
    });
    return { returnOrderId, refunded: true, response: payload ?? null };
  };

  // ---- feeds (bulk) ----------------------------------------------
  // POST /v3/feeds?feedType=... — feed payload is caller-supplied
  // (MP_ITEM / PRICE_AND_PROMOTION / inventory / ... per the Feeds
  // API reference). Returns the feedId to poll via getFeedStatus.
  client.submitFeed = async ({ feedType, payload: feedPayload } = {}) => {
    if (!feedType || typeof feedType !== "string") {
      throw walmartError("walmart_feed_required", "submitFeed needs a feedType (e.g. MP_ITEM, PRICE_AND_PROMOTION, inventory)");
    }
    if (feedPayload === null || feedPayload === undefined) {
      throw walmartError("walmart_feed_required", "submitFeed needs a feed payload — feed content is never invented");
    }
    const body = typeof feedPayload === "string" ? feedPayload : JSON.stringify(feedPayload);
    // Feeds post a raw body, not the JSON wrapper wmRequest builds:
    // call through the same auth path with a raw string body.
    await ensureAccessToken();
    const response = await rawFetch(`${normalizedBase}/v3/feeds?feedType=${encodeURIComponent(feedType)}`, {
      method: "POST",
      headers: {
        "WM_SEC.ACCESS_TOKEN": accessToken,
        "WM_SVC.NAME": WM_SERVICE_NAME,
        "WM_QOS.CORRELATION_ID": randomUUID(),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body,
    });
    const text = await response.text().catch(() => "");
    const parsed = parseBodyText(text);
    if (response.status === 429) {
      throw walmartError("walmart_rate_limited", `Walmart feed submit throttled (429): feeds are 10/hour per type — back off, never retry silently`);
    }
    if (response.status < 200 || response.status >= 300 || !parsed?.feedId) {
      throw walmartError("walmart_error", `Walmart feed submit failed (HTTP ${response.status}): ${parsed?.message ?? parsed?.error ?? "no feedId returned"}`);
    }
    return { feedId: String(parsed.feedId), feedType };
  };

  // GET /v3/feeds/{feedId} — ingestionStatus PROCESSED when done.
  client.getFeedStatus = async ({ feedId }) => {
    if (!feedId) throw walmartError("walmart_feed_required", "getFeedStatus needs a feedId");
    const { notFound, payload } = await wmRequest(`/v3/feeds/${encodeURIComponent(feedId)}`);
    if (notFound || !payload) {
      throw walmartError("walmart_feed_not_found", `no such Walmart feed: ${feedId}`);
    }
    return {
      feedId: String(payload.feedId ?? feedId),
      feedType: payload.feedType ?? null,
      ingestionStatus: payload.ingestionStatus ?? payload.status ?? null,
      itemsReceived: payload.itemsReceived ?? null,
      itemsSucceeded: payload.itemsSucceeded ?? null,
      itemsFailed: payload.itemsFailed ?? null,
    };
  };

  // ---- reports (settlement data, read-only) -----------------------
  // GET /v3/report/reconreport/reconFile — returns a file; the
  // payload is passed through as-is (parsed JSON when the response
  // is JSON, otherwise { contentType, text }). No payout is ever
  // initiated through this client — Walmart has no public
  // payout-initiation API.
  client.getReconReport = async () => {
    const { payload, rawText, contentType } = await wmRequest("/v3/report/reconreport/reconFile");
    if (payload !== null) return { reportType: "recon", format: "json", data: payload };
    return { reportType: "recon", format: "file", contentType, text: rawText };
  };

  return client;
}
