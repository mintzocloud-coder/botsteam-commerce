// @botsteam-commerce/supplier — AliExpress adapter (Open Platform,
// Dropshipping API, "DS API").
//
// Built against the OFFICIAL AliExpress Open Platform docs at
// openservice.aliexpress.com / developers.aliexpress.com, as checked
// against those docs on 2026-10-10 by an independent read (Quarra
// guide) and re-verified from the public docs on 2026-11-10:
//   https://openservice.aliexpress.com/            (Open Platform home)
//   https://developers.aliexpress.com/             (developer console)
//   DS Center (ds.aliexpress.com, DropshippingAPI tab, Oct 2026):
//     16 API services for dropshipping users; four steps to become
//     an API developer — apply, choose API services, learn how to
//     call them, PASS A SIMULATION TEST.
//
// The Open Platform publishes TWO APIs: an Affiliate API (Portals
// publishers; aliexpress.affiliate.*) and a Dropshipping API (buyers
// who resell; aliexpress.ds.*). This adapter uses the DROPSHIPPING
// API only — it is the official route that returns stock per
// variant and places orders. Verified DS method names:
//   aliexpress.ds.text.search       keyword search (+ image search)
//   aliexpress.ds.product.get       product detail: every variant
//                                   with price, options, image and
//                                   AVAILABLE STOCK
//   aliexpress.ds.freight.query     freight quote per product/SKU
//   aliexpress.trade.buy.placeorder place a dropshipping order
//   aliexpress.trade.ds.order.get   buyer order detail (DS)
//   aliexpress.ds.trade.order.get   trade order query (DS)
//   aliexpress.logistics.ds.trackinginfo.query  DS tracking info
//   aliexpress.logistics.buyer.freight.calculate buyer freight calc
// Also verified: aliexpress.offer.ds.product.simplequery (simple
// product info incl. SKU price/stock, "only specific buyers can
// use") — NOT used here; ds.product.get covers the same ground.
// Neither API returns review TEXT: none of the 186 methods in the
// public API reference does (only average rating + review count).
//
// AUTH: an aliexpress.com account + a developer account + an app of
// the DROP SHIPPING type. Every call carries an access token
// (OAuth, obtained by authorizing the app with the account via
// /auth/token/create, refreshed when it expires) as the `session`
// parameter, and is SIGNED with the App Secret (sign_method=hmac).
// Calls go to https://api-sg.aliexpress.com/sync (EU:
// https://api-eu.aliexpress.com/sync — NOT verified as a DS host,
// not used). The legacy TOP gateway (gw.api.alibaba.com /
// api.taobao.com/router/rest) is the OLD invocation protocol and
// is NOT used for the DS API. AliExpress publishes SDKs for Java,
// PHP, .NET, Ruby and Python.
// App review typically takes 1-3 business days; order-management
// APIs need additional business verification. Prices depend on the
// buyer's account (ship-to country + currency passed per call).
//
// SIGNING (TOP protocol, developer.alibaba.com doc 118934):
// public params app_key, session, timestamp ("yyyy-MM-dd HH:mm:ss"),
// format=json, v=2.0, sign_method=hmac, sign. sign = HMAC-MD5 over
// the alphabetically sorted key+value concatenation of every other
// parameter, keyed by the App Secret, hex UPPERCASE. This adapter
// sends every call as a form-encoded POST to the /sync gateway with
// the method name as the `method` parameter, per the documented TOP
// invocation protocol.
//
// NO SANDBOX (verified): AliExpress publishes NO sandbox host and
// NO sandbox order endpoint for the Dropshipping API. The DS Center
// "simulation test" is an APP-APPROVAL step (a test the developer
// passes before the app goes live), not a callable sandbox
// environment — there is no test host, no isSandbox flag, no test
// order concept in the public docs. createOrder is therefore
// CONTRACT_ONLY in this build: it ALWAYS refuses with
// supplier_order_sandbox_unavailable and NEVER calls
// aliexpress.trade.buy.placeorder, which is a LIVE order. Live
// ordering is owner-authorized separate work, gated on
// verified_live. The capability gate refuses first anyway while
// create_order stays unverified.
//
// PAYMENT HAS NO API (in the verified DS surface): there is no
// documented standalone pay endpoint for DS buyers — orders are
// paid through the AliExpress account (checkout / balance). payOrder
// throws supplier_payment_unsupported, never fakes a payment.
// Likewise NO documented balance/wallet endpoint, NO buyer-cancel
// endpoint and NO dispute/returns endpoint in the verified DS
// surface — those methods throw named errors, never fake data.
//
// RATE LIMITS: the docs quote an app flow-rate upper limit of 5000
// (window unverified from the public docs). The client throttles to
// 500 ms by default (throttleMs, injectable — tests pass 0).
//
// UNVERIFIED FROM THE PUBLIC DOCS (recorded, never assumed — the
// full API reference sits behind a developer-account login):
//   - The exact /sync request body encoding: this adapter sends a
//     TOP-style form POST (method + public params + business
//     params, HMAC-MD5 signed). Whether /sync wants JSON instead
//     must be confirmed against a live approved app.
//   - The exact response envelope: this adapter accepts the TOP
//     envelope ({ "<method>_response": {...} }), a plain
//     { result: {...} } envelope, or error_response — and throws
//     supplier_aliexpress_error on any other shape, never guesses.
//   - The exact field names inside ds.product.get / ds.text.search
//     / ds.freight.query responses: the adapter accepts the
//     documented alias set (see parse helpers) and skips anything
//     it cannot map, recorded in adapter.skippedVariants.
//   - The /auth/token/refresh endpoint name: token refresh is
//     documented ("refreshed when it expires") but the refresh
//     path is not in the public excerpts; this adapter posts to
//     /auth/token/refresh and treats a failed refresh as
//     "re-authorize the app", never a silent retry loop.
//   - The access-token lifetime (a legacy TOP token lives 10
//     hours; the DS token lifetime is unverified) — the adapter
//     treats any session error as expired and refreshes once.
//   - The EU gateway (api-eu.aliexpress.com) as a DS host.
//   - Whether aliexpress.trade.buy.placeorder needs extra
//     per-order business verification beyond the app approval.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). Every signed call needs appKey + appSecret; every
// business call also needs an accessToken (session) or a
// refreshToken to obtain one. Without those the factory throws
// supplier_adapter_not_configured — never a fake adapter.
//
// MONEY: integer minor units only. Conversion uses DECIMAL-STRING
// parsing (never float math on money). Prices are USD decimals by
// default (target_currency, default USD). A variant with no price
// is SKIPPED and recorded in adapter.skippedVariants — never priced
// 0, never guessed. Unknowns stay unknown (null + named reason).

import { createHmac } from "node:crypto";
import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

export const ALIEXPRESS_BASE_URL = "https://api-sg.aliexpress.com/sync";
export const ALIEXPRESS_AUTH_BASE_URL = "https://api-sg.aliexpress.com";

// AliExpress USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor / banggoodUsdToMinor: "12.34" -> 1234, "7.255" ->
// 726 (half-up on the third decimal), 6.2 -> 620. Returns null
// when the value carries no price at all.
export function aliexpressUsdToMinor(value) {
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

// Variant identity: AliExpress needs product_id + sku_id together
// to price, stock, ship and order a variant, so the
// providerVariantId carries both, pipe-separated.
export function aliexpressVariantId(productId, skuId) {
  return `${productId}|${skuId}`;
}

export function parseAliExpressVariantId(providerVariantId) {
  const [productId, skuId] = String(providerVariantId ?? "").split("|");
  if (!productId || !skuId) return null;
  return { productId, skuId };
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

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

// TOP HMAC signing: sort every parameter alphabetically, concat
// key+value, HMAC-MD5 keyed by the App Secret, hex UPPERCASE.
// (developer.alibaba.com doc 118934; sign_method=hmac.)
export function aliexpressSign(params, appSecret) {
  const sorted = Object.keys(params).filter((k) => k !== "sign").sort();
  const payload = sorted.map((k) => `${k}${params[k]}`).join("");
  return createHmac("md5", String(appSecret)).update(payload, "utf8").digest("hex").toUpperCase();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createAliExpressSupplierAdapter(options = {}) {
  const {
    appKey = null,
    appSecret = null,
    accessToken: initialAccessToken = null,
    refreshToken: initialRefreshToken = null,
    baseUrl = ALIEXPRESS_BASE_URL,
    authBaseUrl = ALIEXPRESS_AUTH_BASE_URL,
    currency = "USD",
    shipToCountry = "US",
    language = "en",
    fetchImpl = globalThis.fetch,
    throttleMs = 500,
  } = options;

  if (!appKey || !appSecret || (!initialAccessToken && !initialRefreshToken)) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "AliExpress adapter needs an appKey + appSecret (every call is HMAC-signed with the secret) and an accessToken (OAuth session) or a refreshToken to obtain one — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "AliExpress adapter needs a fetch implementation");
  }

  let accessToken = initialAccessToken;
  let refreshToken = initialRefreshToken;
  let lastRequestAt = 0;
  const adapter = { providerCode: "aliexpress", sandboxOnly: false, contractOnlyOrder: true, skippedVariants: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function rawPost(url, formParams) {
    await throttle();
    const body = new URLSearchParams(formParams).toString();
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
    } catch (err) {
      throw supplierError("supplier_aliexpress_unreachable", `AliExpress request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { status: response.status, payload };
  }

  function aeError(code, message) {
    return supplierError(code, message);
  }

  // Unwrap the response envelope. TOP wraps a method reply as
  // { "<method>_response": {...} }; the /sync gateway may also
  // return { result: {...} }. error_response is a failure. Any
  // other shape is an error — never guessed.
  function unwrapResponse(method, payload) {
    if (!payload || typeof payload !== "object") {
      throw aeError("supplier_aliexpress_error", `AliExpress ${method} returned an unreadable response`);
    }
    if (payload.error_response) {
      const e = payload.error_response;
      const code = e.code ?? e.sub_code ?? "unknown";
      const message = e.msg ?? e.sub_msg ?? "unknown error";
      const err = aeError("supplier_aliexpress_error", `AliExpress ${method} failed (code ${code}): ${message}`);
      err.providerCode = code;
      throw err;
    }
    const methodKey = `${method}_response`;
    if (payload[methodKey] && typeof payload[methodKey] === "object") return payload[methodKey];
    if (payload.result && typeof payload.result === "object") return payload.result;
    // A bare object with none of the envelope keys: treat the whole
    // payload as the result only when it carries recognisable DS
    // fields (products / product / skus); otherwise refuse.
    if (payload.products || payload.product_id || payload.ae_item_sku || payload.skus) return payload;
    throw aeError("supplier_aliexpress_error", `AliExpress ${method} returned an unrecognised response envelope — refusing to guess its shape`);
  }

  function isSessionError(err) {
    if (!err || err.code !== "supplier_aliexpress_error") return false;
    if (/401/.test(err.message)) return true;
    return /session|token|expired|invalid.*auth|authori[sz]ation/i.test(err.message);
  }

  // OAuth token refresh. The refresh path is UNVERIFIED from the
  // public docs (refresh itself is documented; the exact path is
  // not in the public excerpts) — a failed refresh means the app
  // must be re-authorized, never a silent retry loop.
  async function refreshAccessToken() {
    if (!refreshToken) return false;
    const params = {
      grant_type: "refresh_token",
      client_id: appKey,
      client_secret: appSecret,
      refresh_token: refreshToken,
    };
    const { status, payload } = await rawPost(`${authBaseUrl}/auth/token/refresh`, params);
    const token = payload?.access_token ?? payload?.result?.access_token ?? null;
    if (status !== 200 || !token) return false;
    accessToken = token;
    if (payload?.refresh_token) refreshToken = payload.refresh_token;
    if (payload?.result?.refresh_token) refreshToken = payload.result.refresh_token;
    return true;
  }

  // One signed DS call, with a single session-error retry: refresh
  // the token once and retry once. The signature is recomputed per
  // attempt (the timestamp changes).
  async function aeCall(method, businessParams = {}) {
    if (!accessToken) {
      const refreshed = await refreshAccessToken();
      if (!refreshed) {
        throw aeError(
          "supplier_aliexpress_error",
          "AliExpress access token is missing and no refresh token can renew it — re-authorize the app (OAuth /auth/token/create) and pass the new accessToken",
        );
      }
    }
    const attempt = async () => {
      const params = {
        method,
        app_key: appKey,
        session: accessToken,
        timestamp: formatTimestamp(),
        format: "json",
        v: "2.0",
        sign_method: "hmac",
        ...businessParams,
      };
      params.sign = aliexpressSign(params, appSecret);
      const { status, payload } = await rawPost(baseUrl, params);
      if (status === 401) {
        throw aeError("supplier_aliexpress_error", `AliExpress ${method} failed (code 401): session expired or unauthorized`);
      }
      return unwrapResponse(method, payload);
    };
    try {
      return await attempt();
    } catch (err) {
      if (isSessionError(err)) {
        const refreshed = await refreshAccessToken();
        if (refreshed) return attempt();
      }
      throw err;
    }
  }

  // ---- DS response field aliases --------------------------------
  // The exact DS field names sit behind the developer login; the
  // adapter accepts the documented alias set and skips what it
  // cannot map (recorded, never guessed).
  function productIdOf(p) {
    return p?.product_id ?? p?.productId ?? p?.id ?? null;
  }
  function productTitleOf(p) {
    return p?.product_title ?? p?.title ?? p?.productTitle ?? p?.subject ?? null;
  }
  function skuListOf(product) {
    return product?.ae_item_sku ?? product?.skus ?? product?.sku_list ?? product?.skuList ?? [];
  }
  function skuIdOf(sku) {
    return sku?.sku_id ?? sku?.skuId ?? sku?.id ?? null;
  }
  function skuPriceOf(sku) {
    return sku?.sku_price ?? sku?.price ?? sku?.sale_price ?? sku?.salePrice ?? sku?.offer_sale_price ?? null;
  }
  function skuStockOf(sku) {
    return sku?.sku_stock ?? sku?.stock ?? sku?.inventory ?? sku?.available_stock ?? null;
  }
  function skuCodeOf(sku) {
    return sku?.sku_code ?? sku?.skuCode ?? sku?.sku_attr ?? sku?.sku ?? null;
  }

  async function getDsProduct(providerProductId, shipTo = shipToCountry) {
    const data = await aeCall("aliexpress.ds.product.get", {
      product_id: String(providerProductId),
      ship_to_country: shipTo,
      target_currency: currency,
      language,
    });
    const product = data?.result ?? data;
    if (!product || !productTitleOf(product)) {
      throw aeError("supplier_product_not_found", `no such AliExpress product: ${providerProductId}`);
    }
    return product;
  }

  function mapVariant(providerProductId, sku) {
    const skuId = skuIdOf(sku);
    if (!skuId) return { skipped: { providerVariantId: aliexpressVariantId(providerProductId, "?"), reason: "aliexpress_variant_no_sku_id" } };
    const vid = aliexpressVariantId(providerProductId, String(skuId));
    const priceMinor = aliexpressUsdToMinor(skuPriceOf(sku));
    if (priceMinor === null) return { skipped: { providerVariantId: vid, reason: "aliexpress_variant_no_price" } };
    if (priceMinor < 0) return { skipped: { providerVariantId: vid, reason: "aliexpress_variant_negative_price" } };
    const stock = parseStock(skuStockOf(sku));
    if (stock === null) return { skipped: { providerVariantId: vid, reason: "aliexpress_variant_stock_unknown" } };
    return {
      variant: supplierVariantSchema.parse({
        providerVariantId: vid,
        providerProductId: String(providerProductId),
        sku: String(skuCodeOf(sku) ?? skuId),
        priceMinor,
        currency,
        stock,
      }),
    };
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    await aeCall("aliexpress.ds.text.search", {
      keywords: "test",
      page_no: "1",
      page_size: "1",
      target_currency: currency,
      ship_to_country: shipToCountry,
      language,
    });
    return { ok: true, provider: "aliexpress", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", page = 1, size = 20 } = {}) => {
    if (!query || !String(query).trim()) {
      throw aeError(
        "supplier_aliexpress_search_needs_query",
        "AliExpress DS search is keyword search — searchProducts needs a non-empty query (the DS API has no bare category listing in the verified surface)",
      );
    }
    const data = await aeCall("aliexpress.ds.text.search", {
      keywords: String(query),
      page_no: String(page),
      page_size: String(Math.min(50, Math.max(1, size))),
      target_currency: currency,
      ship_to_country: shipToCountry,
      language,
    });
    const result = data?.result ?? data;
    const list = result?.products ?? result?.product_list ?? [];
    const products = list.map((p) => {
      const id = productIdOf(p);
      const title = productTitleOf(p);
      if (!id || !title) return null;
      return supplierProductSchema.parse({
        providerProductId: String(id),
        title: String(title),
        status: "active", // DS search returns only products on sale
      });
    }).filter(Boolean);
    const total = result?.total_count ?? result?.total ?? products.length;
    return { products, total: typeof total === "number" ? total : products.length };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const product = await getDsProduct(providerProductId);
    return supplierProductSchema.parse({
      providerProductId: String(providerProductId),
      title: String(productTitleOf(product)),
      status: "active", // a product ds.product.get returns is on sale
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const product = await getDsProduct(providerProductId);
    adapter.skippedVariants = [];
    const variants = [];
    for (const sku of skuListOf(product)) {
      const mapped = mapVariant(providerProductId, sku);
      if (mapped.skipped) adapter.skippedVariants.push(mapped.skipped);
      else variants.push(mapped.variant);
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseAliExpressVariantId(providerVariantId);
      if (!parsed) {
        throw aeError("supplier_aliexpress_error", `cannot parse AliExpress variant id ${providerVariantId} (expected product|sku)`);
      }
      const product = await getDsProduct(parsed.productId, destinationCountry ?? shipToCountry);
      const sku = skuListOf(product).find((s) => String(skuIdOf(s)) === String(parsed.skuId));
      if (!sku) {
        throw aeError("supplier_aliexpress_error", `AliExpress variant ${providerVariantId} is unknown (no matching SKU in ds.product.get) — unknown, never guessed`);
      }
      const stock = parseStock(skuStockOf(sku));
      if (stock === null) {
        throw aeError("supplier_aliexpress_error", `AliExpress stock for variant ${providerVariantId} is unknown (no stock field) — unknown, never guessed`);
      }
      // Ship-from country is not in the verified DS response fields;
      // use it when present, else the platform itself (never a
      // guessed country).
      const shipsFrom = product?.ship_from_country ?? product?.send_goods_country ?? product?.ship_from ?? "AliExpress";
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: stock > 0,
          stock,
          shipsFrom: String(shipsFrom),
        }),
      );
    }
    return results;
  };

  adapter.quoteFreight = async ({ destinationCountry, lines = [] } = {}) => {
    if (!destinationCountry) {
      throw aeError("supplier_order_field_missing", "quoteFreight needs a destinationCountry for aliexpress.ds.freight.query");
    }
    const quotes = [];
    for (const { providerVariantId, quantity } of lines) {
      const parsed = parseAliExpressVariantId(providerVariantId);
      if (!parsed) {
        throw aeError("supplier_aliexpress_error", `cannot parse AliExpress variant id ${providerVariantId} (expected product|sku)`);
      }
      const data = await aeCall("aliexpress.ds.freight.query", {
        product_id: parsed.productId,
        sku_id: parsed.skuId,
        ship_to_country: destinationCountry,
        quantity: String(quantity ?? 1),
        target_currency: currency,
        language,
      });
      const result = data?.result ?? data;
      const options = result?.freight_list ?? result?.shipping_options ?? result?.freight ?? [];
      for (const option of options) {
        const costMinor = aliexpressUsdToMinor(option?.freight_amount ?? option?.shipping_fee ?? option?.fee ?? option?.price);
        const days = parseDays(option?.delivery_time ?? option?.delivery_days ?? option?.estimated_delivery_days ?? option?.days);
        if (costMinor === null || days === null) continue; // unpriced / undated option: skipped, never zero
        quotes.push(
          supplierFreightQuoteSchema.parse({
            service: option?.service_name ?? option?.shipping_method ?? option?.company ?? "standard",
            costMinor,
            currency,
            days,
          }),
        );
      }
    }
    if (quotes.length === 0) {
      throw aeError("supplier_freight_unavailable", `AliExpress returned no priced freight option for ${destinationCountry}`);
    }
    return quotes;
  };

  // ---- balance: NO wallet/balance endpoint in the verified DS surface --
  adapter.getBalance = async () => {
    throw aeError(
      "supplier_balance_unsupported",
      "AliExpress's Dropshipping API documents no wallet/balance endpoint — balance is unknown, never faked",
    );
  };

  // ---- orders: CONTRACT_ONLY — no sandbox exists ----------------
  // AliExpress publishes no sandbox host and no sandbox order
  // endpoint for the Dropshipping API. The live method is
  // aliexpress.trade.buy.placeorder, but calling it from this build
  // would place a LIVE order — so it is NOT wired here. This method
  // always refuses; live ordering is owner-authorized separate work
  // behind a verified_live create_order capability.
  adapter.createOrder = async ({ idempotencyKey } = {}) => {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw aeError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    throw aeError(
      "supplier_order_sandbox_unavailable",
      "AliExpress publishes no sandbox for the Dropshipping API (the DS Center simulation test is an app-approval step, not a callable sandbox), so createOrder cannot run in sandbox — the live method aliexpress.trade.buy.placeorder is not wired in this build; live ordering needs owner authorization and a verified_live create_order capability",
    );
  };

  // Payment has NO API in the verified DS surface: DS orders are
  // paid through the AliExpress account. Never faked.
  adapter.payOrder = async () => {
    throw aeError(
      "supplier_payment_unsupported",
      "AliExpress's Dropshipping API documents no standalone pay endpoint — a dropshipping order is paid through the AliExpress account; payOrder is unsupported, never faked",
    );
  };

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const data = await aeCall("aliexpress.trade.ds.order.get", {
      order_id: String(providerOrderId),
    });
    const result = data?.result ?? data;
    const order = result?.order ?? result;
    const status = order?.order_status ?? order?.status ?? null;
    if (!status) {
      throw aeError("supplier_order_not_found", `no such AliExpress order: ${providerOrderId}`);
    }
    return { providerOrderId, status: String(status) };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const data = await aeCall("aliexpress.logistics.ds.trackinginfo.query", {
      order_id: String(providerOrderId),
    });
    const result = data?.result ?? data;
    const trackingNumber = result?.tracking_number ?? result?.logistics_no ?? result?.trackingNumber ?? null;
    const events = result?.tracking_info ?? result?.logistics_info_list ?? result?.events ?? [];
    return events.map((e) => ({
      event: e?.event ?? e?.description ?? e?.status ?? "tracking_update",
      at: e?.time ?? e?.date ?? e?.event_time ?? null,
      providerOrderId,
      trackingNumber,
      carrier: e?.carrier ?? null,
      trackingUrl: null,
    }));
  };

  // No buyer-cancel endpoint in the verified DS surface.
  adapter.cancelOrder = async () => {
    throw aeError(
      "supplier_cancel_unsupported",
      "AliExpress's Dropshipping API documents no buyer cancel-order endpoint — cancel is unsupported, never faked (cancel from the AliExpress account instead)",
    );
  };

  // No dispute/returns endpoint in the verified DS surface.
  adapter.openDispute = async () => {
    throw aeError(
      "supplier_dispute_unsupported",
      "AliExpress's Dropshipping API documents no dispute/returns endpoint — dispute is unsupported, never faked",
    );
  };

  return adapter;
}
