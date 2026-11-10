// @botsteam-commerce/supplier — Banggood adapter (Open Platform, v1 API).
//
// Built against the OFFICIAL Banggood Open Platform docs at
// api.banggood.com, read in full and verified 2026-11-10 (all doc
// articles are dated 2016-09-30 / 2016-10-14 / 2016-11-28 — the
// platform has not published a newer public revision):
//   https://api.banggood.com/                          (platform intro)
//   index.php?com=document&article_id=1  platform intro
//   article_id=2  Explanation of the API call (GET, query params, UTF-8)
//   article_id=3  Guidance (register -> apply dropship -> Appid/AppSecret)
//   article_id=5  Product information management (flow)
//   article_id=6  Logistic information management (GetShipments)
//   article_id=7  Order information management (ImportOrder flow)
//   article_id=8  GetAccessToken API
//   article_id=9  GetCategoryList API
//   article_id=10 GetProductList API
//   article_id=11 GetProductInfo API
//   article_id=12 GetShipments API
//   article_id=14 ImportOrder API
//   article_id=15 GetOrderInfo API
//   article_id=16 GetTrackInfo API
//   article_id=17 GetOrderHistory API
//   article_id=22 API Call Limits and upgrade (daily quotas)
//   article_id=25 Get Stock API (getStocks)
//
// AUTH: AppId + AppSecret -> GET /getAccessToken?app_id=&app_secret=
// returns { code: 0, access_token, expires_in: 7200 }. Every token is
// valid for 2 HOURS. Every business call passes the token as the
// `access_token` QUERY parameter (not a header). Success = code 0.
// Error codes used here: 11020 token empty, 21020 expired token,
// 21030 token mismatch, 31010 illegal request (unregistered IP),
// 31020 error account, 41010 daily call limit exceeded,
// 12062 duplicate sale_record_id, 12022 must use a sub-category.
//
// ACCESS GATES (verified, article_id=3 + limits page): only VIP,
// Advanced and VVIP dropshippers are eligible for API access; the
// AppId is bound to a verified store domain AND a registered server
// IP (31010 otherwise); the API is FREE; it is disabled
// automatically if no orders are placed for 3 months after
// activation. Support: openplatform@banggood.com.
//
// TEST MODE: every endpoint doc shows a "Test link" on the test host
// https://apibeta.banggood.com with `apiTest=1` (e.g.
// apibeta.banggood.com/order/importOrder?apiTest=1). There is NO
// sandbox flag like CJ's isSandbox=1 and NO separate sandbox order
// concept. This adapter therefore routes createOrder (ImportOrder)
// ONLY to the apibeta test host and never to the production host
// (sandboxOnly: true). Whether a test-host import can later be
// charged on the production site is UNVERIFIED from the public docs
// — the create_order capability stays CONTRACT_ONLY until an owner
// verifies it with a real approved account. Reads use the
// production host (read-only, no money moves).
//
// PAYMENT HAS NO API (verified, article_id=7 step 2): after
// ImportOrder "you could log in Banggood to check and pay for the
// orders" — payment happens on the Banggood website. payOrder
// therefore throws supplier_payment_unsupported, never fakes a
// payment. Likewise there is NO documented balance/wallet endpoint,
// NO cancel-order endpoint and NO dispute/returns endpoint in the
// verified docs — those methods throw named errors, never fake data.
//
// NO KEYWORD SEARCH: GetProductList lists one (sub-)category at a
// time (cat_id required, 20/page max); Banggood documents no
// keyword search. searchProducts therefore REQUIRES categoryId and
// throws supplier_banggood_search_needs_category without one.
//
// PRICES: GetProductInfo returns warehouse_price per warehouse and
// poa_price per option value; the doc formula is
//   price = warehouse_price + poa_price (+ further poa_price...)
// Only the SALE price is returned (no regular price via API).
// Money is integer minor units, decimal-string parsing only.
//
// RATE LIMITS (per AppID per DAY, article_id=22): GetAccessToken
// 100, GetCategoryList 100, GetProductList 500, GetProductInfo 200,
// GetProductStock 300, GetShipments 5000, ImportOrder 5000, other
// order APIs 5000. Access is also granted based on the business
// nature and the previous 30 days' sale history. There is no
// published per-second limit; the client throttles to 500 ms by
// default (throttleMs, injectable — tests pass 0).
//
// UNVERIFIED FROM THE PUBLIC DOCS (recorded, never assumed):
//   - The ImportOrder POST body encoding: the doc's request example
//     is a PHP screenshot image, not readable text. This adapter
//     sends JSON (access_token in the query string, order fields in
//     the JSON body) — the encoding must be confirmed against a
//     live approved account before any live import.
//   - The GetProductStock API (article_id=13) could not be read:
//     fetching it returned the doc index. Stock here uses the
//     Get Stock API (getStocks, article_id=25), which IS verified.
//   - GetCategoryList's production path is
//     /cgi-bin/category/info (its test link is
//     /category/getCategoryList) — the doc's own two links disagree;
//     the production path is used, flagged here.
//   - The "/v2/..." paths with Bearer auth in a third-party
//     Shopify article (DroFX, 2024-09-11) are UNVERIFIED and NOT
//     used: they contradict the official v1 docs (query-param
//     token, no /v2/ anywhere in the official docs).
//   - Token refresh: there is no refresh-token endpoint; an
//     expired token is re-exchanged with app_id/app_secret.
//   - Whether apibeta test imports appear in the production
//     ApiOrderList / can be charged (see TEST MODE above).
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With neither (appId+appSecret) nor accessToken the
// factory throws supplier_adapter_not_configured — never a fake
// adapter.
//
// MONEY: integer minor units only. Conversion uses DECIMAL-STRING
// parsing (never float math on money). A variant with no price is
// SKIPPED and recorded in adapter.skippedVariants — never priced 0,
// never guessed. Unknowns stay unknown (null + named reason).

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

export const BANGGOOD_BASE_URL = "https://api.banggood.com";
export const BANGGOOD_TEST_BASE_URL = "https://apibeta.banggood.com";

// Banggood USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor: "12.34" -> 1234, "7.255" -> 726 (half-up on the
// third decimal), 6.2 -> 620. Returns null when the value carries
// no price at all.
export function banggoodUsdToMinor(value) {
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

// Banggood wants the country as its ISO 3166-1 English short name,
// lower case (GetShipments doc, article_id=12; country list,
// article_id=19). This table maps ISO alpha-2 codes to that name.
// A code with no entry here is UNKNOWN — never guessed from the
// code letters; the call refuses with
// supplier_banggood_country_unsupported.
export const BANGGOOD_COUNTRY_NAMES = {
  US: "united states",
  GB: "united kingdom",
  CA: "canada",
  AU: "australia",
  DE: "germany",
  FR: "france",
  IT: "italy",
  ES: "spain",
  NL: "netherlands",
  BE: "belgium",
  CH: "switzerland",
  AT: "austria",
  SE: "sweden",
  NO: "norway",
  DK: "denmark",
  FI: "finland",
  IE: "ireland",
  PT: "portugal",
  PL: "poland",
  CZ: "czech republic",
  HU: "hungary",
  GR: "greece",
  TR: "turkey",
  RU: "russian federation",
  UA: "ukraine",
  IN: "india",
  JP: "japan",
  KR: "korea, republic of",
  CN: "china",
  HK: "hong kong",
  TW: "taiwan",
  SG: "singapore",
  MY: "malaysia",
  ID: "indonesia",
  TH: "thailand",
  VN: "viet nam",
  PH: "philippines",
  NZ: "new zealand",
  ZA: "south africa",
  NG: "nigeria",
  KE: "kenya",
  EG: "egypt",
  IL: "israel",
  AE: "united arab emirates",
  SA: "saudi arabia",
  BR: "brazil",
  MX: "mexico",
  AR: "argentina",
  CL: "chile",
  CO: "colombia",
  PE: "peru",
};

export function banggoodCountryName(code) {
  if (!code) return null;
  return BANGGOOD_COUNTRY_NAMES[String(code).toUpperCase()] ?? null;
}

function parseDays(shipday) {
  if (shipday === null || shipday === undefined || shipday === "") return null;
  if (typeof shipday === "number") return Math.max(1, Math.trunc(shipday));
  const match = String(shipday).match(/\d+/);
  return match ? Math.max(1, parseInt(match[0], 10)) : null;
}

function parseStock(stock) {
  if (stock === null || stock === undefined || stock === "") return null;
  const n = parseInt(String(stock).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Variant identity: Banggood needs product_id + warehouse + poa_id
// together to price, stock, ship and order a variant, so the
// providerVariantId carries all three, pipe-separated. "-" stands
// for "no POA" (a product with no option values).
export function banggoodVariantId(productId, warehouse, poaId) {
  return `${productId}|${warehouse}|${poaId ?? "-"}`;
}

export function parseBanggoodVariantId(providerVariantId) {
  const [productId, warehouse, poaId] = String(providerVariantId ?? "").split("|");
  if (!productId || !warehouse) return null;
  return { productId, warehouse, poaId: poaId && poaId !== "-" ? poaId : null };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createBanggoodSupplierAdapter(options = {}) {
  const {
    appId = null,
    appSecret = null,
    accessToken: initialAccessToken = null,
    accessTokenExpiresAt = null,
    baseUrl = BANGGOOD_BASE_URL,
    testBaseUrl = BANGGOOD_TEST_BASE_URL,
    fetchImpl = globalThis.fetch,
    throttleMs = 500,
  } = options;

  if ((!appId || !appSecret) && !initialAccessToken) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Banggood adapter needs an appId + appSecret (exchanged for a 2-hour access token) or an accessToken passed via options — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "Banggood adapter needs a fetch implementation");
  }

  let accessToken = initialAccessToken;
  let tokenExpiresAt = accessTokenExpiresAt; // epoch ms, null = unknown (assume valid until Banggood says 21020)
  let lastRequestAt = 0;
  const orders = new Map(); // saleRecordId (providerOrderId) -> order result
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId
  const orderIds = new Map(); // saleRecordId -> Banggood order_id (resolved via GetOrderInfo)
  const adapter = { providerCode: "banggood", sandboxOnly: true, skippedVariants: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function rawRequest(url, { method = "GET", body = null } = {}) {
    await throttle();
    const headers = { "Content-Type": "application/json" };
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_banggood_unreachable", `Banggood request failed before a response: ${err.message}`);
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
    if (status === 200 && payload && payload.code === 0) return payload;
    const code = payload?.code ?? status;
    const message = payload?.msg ?? payload?.message ?? `HTTP ${status}`;
    throw supplierError("supplier_banggood_error", `Banggood ${path} failed (code ${code}): ${message}`);
  }

  // GET /getAccessToken?app_id=&app_secret= — token valid 2 hours
  // (expires_in 7200). Do NOT call frequently: the token endpoint
  // is limited to 100 calls/day/AppID and Banggood rate-limits
  // refreshes with 41010.
  async function exchangeAccessToken() {
    if (!appId || !appSecret) {
      throw supplierError(
        "supplier_banggood_error",
        "Banggood access token expired and no appId/appSecret were passed to re-exchange it (token refresh needs the app credentials)",
      );
    }
    const url = `${baseUrl}/getAccessToken?${new URLSearchParams({ app_id: appId, app_secret: appSecret }).toString()}`;
    const { payload } = await rawRequest(url, { method: "GET" });
    const data = checkSuccess(200, payload, "/getAccessToken");
    if (!data?.access_token) {
      throw supplierError("supplier_banggood_error", "Banggood getAccessToken returned no access_token");
    }
    accessToken = data.access_token;
    const expiresIn = Number(data.expires_in) || 7200;
    // Refresh 60 s early so a token never dies mid-call.
    tokenExpiresAt = Date.now() + Math.max(0, expiresIn - 60) * 1000;
    return accessToken;
  }

  async function ensureAccessToken() {
    if (!accessToken) return exchangeAccessToken();
    if (tokenExpiresAt && Date.now() >= tokenExpiresAt) return exchangeAccessToken();
    return accessToken;
  }

  // One authenticated Banggood GET, with a single 21020/21030
  // retry: re-exchange the token and retry once.
  async function bgGet(path, query = {}) {
    await ensureAccessToken();
    const buildUrl = (host) =>
      `${host}${path}?${new URLSearchParams({ access_token: accessToken, lang: "en", ...query }).toString()}`;
    let { status, payload } = await rawRequest(buildUrl(baseUrl));
    if (payload?.code === 21020 || payload?.code === 21030) {
      await exchangeAccessToken();
      ({ status, payload } = await rawRequest(buildUrl(baseUrl)));
    }
    return checkSuccess(status, payload, path);
  }

  // POST ImportOrder — TEST HOST ONLY (sandboxOnly). There is no
  // sandbox flag; apibeta + apiTest=1 is Banggood's own documented
  // test link for this endpoint.
  async function bgImportOrder(body) {
    await ensureAccessToken();
    const buildUrl = (host) =>
      `${host}/order/importOrder?${new URLSearchParams({ access_token: accessToken, apiTest: "1", lang: "en" }).toString()}`;
    let result;
    try {
      const { status, payload } = await rawRequest(buildUrl(testBaseUrl), { method: "POST", body });
      result = checkSuccess(status, payload, "/order/importOrder");
    } catch (err) {
      if (err.code === "supplier_banggood_error" && /code 21020|code 21030/.test(err.message)) {
        await exchangeAccessToken();
        const { status, payload } = await rawRequest(buildUrl(testBaseUrl), { method: "POST", body });
        result = checkSuccess(status, payload, "/order/importOrder");
      } else {
        throw err;
      }
    }
    return result;
  }

  function bgError(code, message) {
    return supplierError(code, message);
  }

  async function getProductInfo(providerProductId) {
    const data = await bgGet("/product/getProductInfo", { product_id: providerProductId, currency: "USD" });
    if (!data?.product_name) {
      throw bgError("supplier_product_not_found", `no such Banggood product: ${providerProductId}`);
    }
    return data;
  }

  async function getStocks(providerProductId) {
    const data = await bgGet("/product/getStocks", { product_id: providerProductId });
    return data?.stocks ?? [];
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    await bgGet("/cgi-bin/category/info", { page: "1" });
    return { ok: true, provider: "banggood", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", categoryId = null, page = 1, size = 20 } = {}) => {
    if (!categoryId) {
      throw bgError(
        "supplier_banggood_search_needs_category",
        "Banggood has no keyword search API — GetProductList lists one (sub-)category at a time, so searchProducts needs a categoryId (from GetCategoryList); the query text is not sent to Banggood",
      );
    }
    const data = await bgGet("/product/getProductList", {
      cat_id: String(categoryId),
      page: String(page),
    });
    const list = data?.product_list ?? [];
    const products = list.slice(0, Math.min(20, Math.max(1, size))).map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.product_id),
        title: p.product_name ?? String(p.product_id),
        status: "active", // GetProductList returns only products on sale
      }),
    );
    return { products, total: data?.product_total ?? products.length };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const data = await getProductInfo(providerProductId);
    return supplierProductSchema.parse({
      providerProductId: String(providerProductId),
      title: data.product_name,
      status: "active", // a product GetProductInfo returns is on sale
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const info = await getProductInfo(providerProductId);
    const stocks = await getStocks(providerProductId);
    // Stock is keyed by (warehouse, poa_id); the doc example shows
    // stock as a string ("556").
    const stockByKey = new Map();
    for (const entry of stocks) {
      const warehouse = entry.warehouse;
      for (const row of entry.stock_list ?? entry.stocks_list ?? []) {
        const key = `${warehouse}|${row.poa_id ?? ""}`;
        const stock = parseStock(row.stock);
        if (stock !== null) stockByKey.set(key, stock);
      }
    }
    adapter.skippedVariants = [];
    const variants = [];
    const warehouses = info.warehouse_list ?? [];
    // Price = warehouse_price + poa_price (doc formula). Each
    // option value is one variant in one warehouse.
    const optionValues = [];
    for (const option of info.poa_list ?? []) {
      for (const value of option.option_values ?? []) {
        optionValues.push(value);
      }
    }
    for (const warehouseEntry of warehouses) {
      const warehouse = warehouseEntry.warehouse;
      const baseMinor = banggoodUsdToMinor(warehouseEntry.warehouse_price);
      if (baseMinor === null) {
        adapter.skippedVariants.push({ providerVariantId: banggoodVariantId(providerProductId, warehouse, null), reason: "banggood_variant_no_price" });
        continue;
      }
      if (baseMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: banggoodVariantId(providerProductId, warehouse, null), reason: "banggood_variant_negative_price" });
        continue;
      }
      const values = optionValues.length > 0 ? optionValues : [null];
      for (const value of values) {
        const vid = banggoodVariantId(providerProductId, warehouse, value?.poa_id ?? null);
        const poaMinor = value === null ? 0 : banggoodUsdToMinor(value.poa_price);
        if (poaMinor === null) {
          adapter.skippedVariants.push({ providerVariantId: vid, reason: "banggood_variant_no_price" });
          continue;
        }
        const priceMinor = baseMinor + poaMinor;
        if (priceMinor < 0) {
          adapter.skippedVariants.push({ providerVariantId: vid, reason: "banggood_variant_negative_price" });
          continue;
        }
        const stock = stockByKey.get(`${warehouse}|${value?.poa_id ?? ""}`);
        if (stock === undefined) {
          adapter.skippedVariants.push({ providerVariantId: vid, reason: "banggood_variant_stock_unknown" });
          continue;
        }
        variants.push(
          supplierVariantSchema.parse({
            providerVariantId: vid,
            providerProductId: String(providerProductId),
            sku: value?.poa ?? value?.poa_id ?? String(providerProductId),
            priceMinor,
            currency: "USD",
            stock,
          }),
        );
      }
    }
    return variants;
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseBanggoodVariantId(providerVariantId);
      if (!parsed) {
        throw bgError("supplier_banggood_error", `cannot parse Banggood variant id ${providerVariantId} (expected product|warehouse|poa)`);
      }
      const stocks = await getStocks(parsed.productId);
      let found;
      for (const entry of stocks) {
        if (entry.warehouse !== parsed.warehouse) continue;
        for (const row of entry.stock_list ?? entry.stocks_list ?? []) {
          if (String(row.poa_id ?? "") === String(parsed.poaId ?? "")) {
            found = { stock: parseStock(row.stock), warehouse: entry.warehouse };
          }
        }
      }
      if (!found || found.stock === null) {
        throw bgError(
          "supplier_banggood_error",
          `Banggood stock for variant ${providerVariantId} is unknown (no matching warehouse/poa row) — unknown, never guessed`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: found.stock > 0,
          stock: found.stock,
          shipsFrom: found.warehouse,
        }),
      );
    }
    return results;
  };

  adapter.quoteFreight = async ({ destinationCountry, lines = [] } = {}) => {
    const country = banggoodCountryName(destinationCountry);
    if (!country) {
      throw bgError(
        "supplier_banggood_country_unsupported",
        `Banggood needs the destination as its ISO English short name (lower case) and no mapping is known for country code ${destinationCountry} — the country is unknown, never guessed`,
      );
    }
    const quotes = [];
    for (const { providerVariantId, quantity } of lines) {
      const parsed = parseBanggoodVariantId(providerVariantId);
      if (!parsed) {
        throw bgError("supplier_banggood_error", `cannot parse Banggood variant id ${providerVariantId} (expected product|warehouse|poa)`);
      }
      const data = await bgGet("/product/getShipments", {
        product_id: parsed.productId,
        warehouse: parsed.warehouse,
        country,
        ...(parsed.poaId ? { poa_id: parsed.poaId } : {}),
        quantity: String(quantity ?? 1),
        currency: "USD",
      });
      for (const option of data?.shipment_list ?? []) {
        const costMinor = banggoodUsdToMinor(option.shipfee);
        const days = parseDays(option.shipday);
        if (costMinor === null || days === null) continue; // unpriced / undated option: skipped, never zero
        quotes.push(
          supplierFreightQuoteSchema.parse({
            service: option.shipmethod_name ?? option.shipmethod_code ?? "standard",
            costMinor,
            currency: data.currency ?? "USD",
            days,
          }),
        );
      }
    }
    if (quotes.length === 0) {
      throw bgError("supplier_freight_unavailable", `Banggood returned no priced freight option for ${destinationCountry}`);
    }
    return quotes;
  };

  // ---- balance: NO wallet/balance endpoint in the verified docs --
  adapter.getBalance = async () => {
    throw bgError(
      "supplier_balance_unsupported",
      "Banggood's Open Platform documents no wallet/balance endpoint — balance is unknown, never faked",
    );
  };

  // ---- orders (TEST HOST ONLY — apibeta + apiTest=1) -------------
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
      throw bgError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    // The idempotency key IS the partner-unique sale_record_id.
    const country = banggoodCountryName(destinationCountry ?? shippingCountry);
    if (!country) {
      throw bgError(
        "supplier_banggood_country_unsupported",
        `Banggood needs the destination as its ISO English short name (lower case) and no mapping is known for country code ${destinationCountry ?? shippingCountry} — the country is unknown, never guessed`,
      );
    }
    for (const [field, value] of [
      ["shippingProvince", shippingProvince],
      ["shippingCity", shippingCity],
      ["shippingCustomerName", shippingCustomerName],
      ["shippingAddress", shippingAddress],
      ["shippingPostcode", shippingPostcode],
      ["shippingTelephone", shippingTelephone],
      ["logisticName", logisticName],
    ]) {
      if (!value) {
        throw bgError("supplier_order_field_missing", `createOrder needs ${field} for a Banggood ImportOrder (never guessed)`);
      }
    }
    if (currency !== "USD") {
      throw bgError("supplier_order_field_missing", `Banggood orders price in USD, got currency ${currency}`);
    }
    // Stock-check every line first: an out-of-stock line refuses
    // the order before any Banggood order is imported.
    const productList = [];
    for (const line of lines) {
      const parsed = parseBanggoodVariantId(line.providerVariantId);
      if (!parsed) {
        throw bgError("supplier_banggood_error", `cannot parse Banggood variant id ${line.providerVariantId} (expected product|warehouse|poa)`);
      }
      const availability = await adapter.getAvailability({ variants: [{ providerVariantId: line.providerVariantId }], destinationCountry });
      if (availability[0].stock < line.quantity) {
        throw bgError(
          "supplier_out_of_stock",
          `Banggood variant ${line.providerVariantId} has ${availability[0].stock} in stock, ${line.quantity} requested`,
        );
      }
      productList.push({
        product_id: parsed.productId,
        ...(parsed.poaId ? { poa_id: parsed.poaId } : {}),
        quantity: line.quantity,
        Warehouse: parsed.warehouse,
        ...(logisticName ? { shipmethod_code: logisticName } : {}),
      });
    }
    const totalQuantity = lines.reduce((sum, l) => sum + (l.quantity ?? 0), 0);
    let data;
    try {
      data = await bgImportOrder({
        sale_record_id: idempotencyKey,
        delivery_name: shippingCustomerName,
        delivery_country: country,
        delivery_state: shippingProvince,
        delivery_city: shippingCity,
        delivery_street_address: shippingAddress,
        ...(shippingAddress2 ? { delivery_street_address2: shippingAddress2 } : {}),
        delivery_postcode: shippingPostcode,
        delivery_telephone: shippingTelephone,
        product_total: totalQuantity,
        product_list: productList,
        currency: "USD",
      });
    } catch (err) {
      // A failure after the request was sent may still have
      // imported the order: the effect is UNKNOWN, never FAILED.
      // Reconcile via getOrderStatus before any retry. That
      // includes a 12062 duplicate sale_record_id here: it can
      // mean the import actually landed (e.g. after a 21020
      // token retry re-sent it).
      if (err.code === "supplier_banggood_unreachable" || /code 12062/.test(err.message)) {
        throw bgError("supplier_order_unknown_effect", `Banggood ImportOrder outcome unknown (${err.message}) — reconcile via getOrderStatus before retrying`);
      }
      throw err;
    }
    // code 1 = "cart question": Banggood wants the partner to log
    // in to the ApiOrderList page — the import did not succeed.
    if (data?.code === 1) {
      throw bgError("supplier_banggood_error", "Banggood ImportOrder returned code 1 (cart question) — log in to the Banggood ApiOrderList page; the order was not imported cleanly");
    }
    if (data?.failure_total > 0) {
      const reasons = (data.failure_list ?? []).map((f) => `${f.product_id}: ${f.error_desc ?? "unknown error"}`).join("; ");
      throw bgError("supplier_banggood_error", `Banggood ImportOrder failed ${data.failure_total} of ${data.product_total} products: ${reasons}`);
    }
    if (!data || data.sale_record_id !== idempotencyKey) {
      throw bgError("supplier_banggood_error", "Banggood ImportOrder returned no matching sale_record_id");
    }
    const result = {
      providerOrderId: String(idempotencyKey),
      externalNumber: String(idempotencyKey),
      effect: "created",
      status: "imported", // imported, NOT paid: payment happens on banggood.com (article_id=7)
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // Payment has NO API: Banggood orders are paid by logging in to
  // banggood.com (article_id=7 step 2). Never faked.
  adapter.payOrder = async () => {
    throw bgError(
      "supplier_payment_unsupported",
      "Banggood has no payment API — an imported order is paid by logging in to banggood.com and paying there; payOrder is unsupported, never faked",
    );
  };

  async function resolveBanggoodOrderId(saleRecordId) {
    const cached = orderIds.get(saleRecordId);
    if (cached) return cached;
    const data = await bgGet("/order/getOrderInfo", { sale_record_id: saleRecordId });
    const first = data?.sale_record_id_list?.[0]?.order_list?.[0];
    if (!first?.order_id) {
      throw bgError("supplier_order_not_found", `no such Banggood order for sale_record_id ${saleRecordId}`);
    }
    orderIds.set(saleRecordId, String(first.order_id));
    return { orderId: String(first.order_id), status: String(first.status ?? "unknown") };
  }

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const resolved = await resolveBanggoodOrderId(providerOrderId);
    return { providerOrderId, status: resolved.status };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const resolved = await resolveBanggoodOrderId(providerOrderId);
    const orderId = resolved.orderId;
    const history = await bgGet("/order/getOrderHistory", { sale_record_id: providerOrderId, order_id: orderId });
    const trackingNumber = history?.track_number ?? null;
    const track = await bgGet("/order/getTrackInfo", { order_id: orderId });
    const events = track?.track_info ?? [];
    return events.map((e) => ({
      event: e.event ?? "tracking_update",
      at: e.time ?? null,
      providerOrderId,
      trackingNumber,
      carrier: null,
      trackingUrl: null,
    }));
  };

  // No cancel-order endpoint in the verified docs.
  adapter.cancelOrder = async () => {
    throw bgError(
      "supplier_cancel_unsupported",
      "Banggood's Open Platform documents no cancel-order endpoint — cancel is unsupported, never faked (cancel from the Banggood account instead)",
    );
  };

  // No dispute/returns endpoint in the verified docs.
  adapter.openDispute = async () => {
    throw bgError(
      "supplier_dispute_unsupported",
      "Banggood's Open Platform documents no dispute/returns endpoint — dispute is unsupported, never faked",
    );
  };

  return adapter;
}
