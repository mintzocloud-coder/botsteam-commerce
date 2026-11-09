// @botsteam-commerce/supplier — CJ Dropshipping adapter (API 2.0).
//
// Built against the official CJ API 2.0 docs at
// developers.cjdropshipping.com, verified 2026-11-10. Base URL:
//   https://developers.cjdropshipping.com/api2.0/v1
// Auth: API key -> access token (POST /authentication/getAccessToken,
// both tokens 180 days per the official page today; older mirrors
// said 15 days — treat 180 as current, discrepancy noted in docs).
// Every business call sends header `CJ-Access-Token: <token>`.
// Success = HTTP 200 AND code 200 or 0.
//
// SANDBOX-ONLY BUILD: createOrder ALWAYS sends isSandbox=1. Live
// ordering is a separate, owner-authorized change. There is no
// separate sandbox host (a third-party claim of
// sandbox.cjdropshipping.com is UNVERIFIED — not used); sandbox is
// the isSandbox flag, and it still needs a CJ account + API key,
// so live sandbox verification is BLOCKED_EXTERNAL on the owner.
// This adapter is verified against MOCKED CJ responses only.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With no apiKey and no accessToken the factory throws
// supplier_adapter_not_configured — never a fake adapter.
//
// MONEY: integer minor units only. CJ prices are USD decimals;
// conversion uses DECIMAL-STRING parsing (never float math on
// money). A variant with no price from CJ is SKIPPED and recorded
// in adapter.skippedVariants — never priced 0, never guessed.
// Unknowns stay unknown (null + named reason), never zero.
//
// METHODS NOT COVERED BY THE VERIFIED DOCS (named error, never
// fabricated data):
//   - getBalance: no wallet/balance endpoint is documented in
//     API 2.0 (the docs' "makeup list" is unpaid bills, not a
//     balance) -> supplier_balance_unsupported.
//   - openDispute: returns/disputes go through CJ Ticket APIs,
//     not in the verified API 2.0 surface -> supplier_dispute_unsupported.
//   - payOrder: there is no documented standalone live-pay call
//     (live orders pay by balance at creation, payType=2, or via
//     makeup bills). This build pays SANDBOX orders only, via
//     POST /shopping/sandbox/simulatePay. Live pay is
//     owner-authorized separate work.
//   - cancelOrder: DEL /shopping/order/deleteOrder — only orders
//     in CREATED / IN_CART can be deleted. A later-state order is
//     refused by CJ and the CJ error surfaces as-is.
//   - Private-inventory stock APIs
//     (POST /product/stock/privateInventory/...) are account-bound
//     and out of scope for this build.
//
// RATE LIMITS: max 10 req/s per IP; Free tier 1 req/s. The client
// throttles to 1 req/s by default (throttleMs, injectable /
// overridable — tests pass 0 so they are not slowed). Points
// quota: 50,000/day; listV2 = 50 pts/call, query/variant/stock/
// freight = 10 pts/call; 429 on exhaustion. 30 days with zero
// transactions revokes the API (error 1600014).

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

export const CJ_BASE_URL = "https://developers.cjdropshipping.com/api2.0/v1";

// CJ USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). "12.34" -> 1234,
// "7.255" -> 726 (half-up on the third decimal), 6.2 -> 620.
// Returns null when the value carries no price at all.
export function cjUsdToMinor(value) {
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

function parseDays(aging) {
  if (aging === null || aging === undefined || aging === "") return null;
  if (typeof aging === "number") return Math.max(1, Math.trunc(aging));
  const match = String(aging).match(/\d+/);
  return match ? Math.max(1, parseInt(match[0], 10)) : null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createCjSupplierAdapter(options = {}) {
  const {
    apiKey = null,
    accessToken: initialAccessToken = null,
    refreshToken: initialRefreshToken = null,
    baseUrl = CJ_BASE_URL,
    fetchImpl = globalThis.fetch,
    throttleMs = 1000,
  } = options;

  if (!apiKey && !initialAccessToken) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "CJ adapter needs an apiKey (exchanged for an access token) or an accessToken passed via options — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "CJ adapter needs a fetch implementation");
  }

  let accessToken = initialAccessToken;
  let refreshToken = initialRefreshToken;
  let lastRequestAt = 0;
  const orders = new Map(); // providerOrderId -> order result
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId
  const adapter = { providerCode: "cj", sandboxOnly: true, skippedVariants: [] };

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
    if (auth && accessToken) headers["CJ-Access-Token"] = accessToken;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_cj_unreachable", `CJ request failed before a response: ${err.message}`);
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
    if (status === 200 && payload && (payload.code === 200 || payload.code === 0)) {
      return payload.data ?? null;
    }
    const code = payload?.code ?? status;
    const message = payload?.message ?? payload?.msg ?? `HTTP ${status}`;
    const detail =
      code === 1600014
        ? "CJ API revoked after 30 days with zero transactions (error 1600014)"
        : `${message}`;
    throw supplierError("supplier_cj_error", `CJ ${path} failed (code ${code}): ${detail}`);
  }

  async function exchangeAccessToken() {
    const { payload } = await rawRequest("/authentication/getAccessToken", {
      method: "POST",
      body: { apiKey },
      auth: false,
    });
    const data = checkSuccess(200, payload, "/authentication/getAccessToken");
    if (!data?.accessToken) {
      throw supplierError("supplier_cj_error", "CJ getAccessToken returned no accessToken");
    }
    accessToken = data.accessToken;
    if (data.refreshToken) refreshToken = data.refreshToken;
    return accessToken;
  }

  async function refreshAccessToken() {
    if (!refreshToken) return false;
    const { payload } = await rawRequest("/authentication/refreshAccessToken", {
      method: "POST",
      body: { refreshToken },
      auth: false,
    });
    if (!(payload && (payload.code === 200 || payload.code === 0)) || !payload.data?.accessToken) {
      return false;
    }
    accessToken = payload.data.accessToken;
    if (payload.data.refreshToken) refreshToken = payload.data.refreshToken;
    return true;
  }

  // One authenticated CJ call, with a single 401 retry: refresh the
  // token (or re-exchange the API key) and retry once.
  async function cjRequest(path, { method = "GET", body = null, query = null } = {}) {
    if (!accessToken) await exchangeAccessToken();
    const fullPath = query ? `${path}?${new URLSearchParams(query).toString()}` : path;
    let { status, payload } = await rawRequest(fullPath, { method, body });
    const authedFailed = status === 401 || payload?.code === 401;
    if (authedFailed) {
      const refreshed = (await refreshAccessToken()) || (apiKey ? (await exchangeAccessToken(), true) : false);
      if (refreshed) {
        ({ status, payload } = await rawRequest(fullPath, { method, body }));
      }
    }
    return checkSuccess(status, payload, path);
  }

  function cjError(code, message) {
    return supplierError(code, message);
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    await cjRequest("/product/getCategory");
    return { ok: true, provider: "cj", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", page = 1, size = 20 } = {}) => {
    const data = await cjRequest("/product/listV2", {
      query: {
        keyWord: String(query ?? ""),
        page: String(page),
        size: String(Math.min(100, Math.max(1, size))),
        features: "enable_category",
      },
    });
    const list = data?.list ?? data?.products ?? [];
    const products = list.map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.id ?? p.productSku ?? p.pid),
        title: p.nameEn ?? p.productNameEn ?? String(p.id ?? p.productSku),
        status: p.saleStatus === 3 ? "active" : "inactive",
      }),
    );
    return { products, total: data?.total ?? products.length };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const data = await cjRequest("/product/query", { query: { pid: providerProductId } });
    if (!data) throw cjError("supplier_product_not_found", `no such CJ product: ${providerProductId}`);
    // /product/query does not always carry saleStatus; a product
    // CJ returns by pid is treated as active unless it says otherwise.
    return supplierProductSchema.parse({
      providerProductId: String(data.pid ?? providerProductId),
      title: data.productNameEn ?? data.nameEn ?? String(providerProductId),
      status: data.saleStatus === undefined || data.saleStatus === 3 ? "active" : "inactive",
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const data = await cjRequest("/product/query", { query: { pid: providerProductId } });
    if (!data) throw cjError("supplier_product_not_found", `no such CJ product: ${providerProductId}`);
    const rawVariants = data.variants ?? [];
    // Stock is not in the /product/query response: fetch it per
    // product from getInventoryByPid (variantInventories[]).
    let stockByVid = new Map();
    try {
      const stock = await cjRequest("/product/stock/getInventoryByPid", { query: { pid: providerProductId } });
      for (const entry of stock?.variantInventories ?? []) {
        const vid = String(entry.vid ?? entry.variantId ?? "");
        const perWarehouse = entry.inventories ?? [];
        const stockValue =
          entry.inventory ?? entry.totalInventory ?? entry.stock ??
          (perWarehouse.length > 0
            ? perWarehouse.reduce((sum, w) => sum + (w.inventory ?? w.stock ?? 0), 0)
            : undefined);
        if (vid && typeof stockValue === "number") stockByVid.set(vid, stockValue);
      }
    } catch {
      // Stock lookup failed: variants are still listed below, but
      // any variant whose stock stays unknown is skipped with a
      // recorded reason rather than guessed at 0.
      stockByVid = new Map();
    }
    adapter.skippedVariants = [];
    const variants = [];
    for (const v of rawVariants) {
      const vid = String(v.vid ?? v.variantId ?? "");
      const priceMinor = cjUsdToMinor(v.variantSellPrice);
      if (priceMinor === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "cj_variant_no_price" });
        continue;
      }
      if (priceMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "cj_variant_negative_price" });
        continue;
      }
      const stock = stockByVid.get(vid);
      if (stock === undefined) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "cj_variant_stock_unknown" });
        continue;
      }
      variants.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: String(data.pid ?? providerProductId),
          sku: v.variantSku ?? vid,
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
      const data = await cjRequest("/product/stock/queryByVid", { query: { vid: providerVariantId } });
      const stock = data?.inventory ?? data?.totalInventory ?? data?.stock;
      if (typeof stock !== "number") {
        throw cjError(
          "supplier_cj_error",
          `CJ stock response for vid ${providerVariantId} carries no inventory (unknown, never guessed)`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: stock > 0,
          stock,
          shipsFrom: data.warehouseName ?? data.warehouse ?? "CJ",
        }),
      );
    }
    return results;
  };

  adapter.quoteFreight = async ({ destinationCountry, lines = [] } = {}) => {
    const data = await cjRequest("/logistic/freightCalculate", {
      method: "POST",
      body: {
        startCountryCode: "CN",
        endCountryCode: destinationCountry,
        products: lines.map(({ providerVariantId, quantity }) => ({ vid: providerVariantId, quantity })),
      },
    });
    const options = Array.isArray(data) ? data : (data?.list ?? data?.logistics ?? []);
    const quotes = [];
    for (const option of options) {
      const costMinor = cjUsdToMinor(option.logisticPrice ?? option.totalPostageFee);
      const days = parseDays(option.logisticAging ?? option.aging);
      if (costMinor === null || days === null) continue; // unpriced / undated option: skipped, never zero
      quotes.push(
        supplierFreightQuoteSchema.parse({
          service: option.logisticName ?? option.service ?? "standard",
          costMinor,
          currency: "USD",
          days,
        }),
      );
    }
    if (quotes.length === 0) {
      throw cjError("supplier_freight_unavailable", `CJ returned no priced freight option for ${destinationCountry}`);
    }
    return quotes;
  };

  // ---- balance: NOT documented in CJ API 2.0 -------------------
  adapter.getBalance = async () => {
    throw cjError(
      "supplier_balance_unsupported",
      "CJ API 2.0 documents no wallet/balance endpoint (the docs' makeup list is unpaid bills, not a balance) — balance is unknown, never faked",
    );
  };

  // ---- orders (sandbox only) -----------------------------------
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
    logisticName,
    fromCountryCode = "CN",
  } = {}) => {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw cjError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    const existing = byIdempotency.get(idempotencyKey);
    if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
    // The idempotency key IS the partner-unique CJ orderNumber.
    for (const field of ["shippingProvince", "shippingCity", "shippingCustomerName", "shippingAddress", "logisticName"]) {
      if (!{ shippingProvince, shippingCity, shippingCustomerName, shippingAddress, logisticName }[field]) {
        throw cjError("supplier_order_field_missing", `createOrder needs ${field} for a CJ order (never guessed)`);
      }
    }
    if (currency !== "USD") {
      throw cjError("supplier_order_field_missing", `CJ orders price in USD, got currency ${currency}`);
    }
    // Stock-check every line first: an out-of-stock line refuses
    // the order before any CJ order is created.
    for (const line of lines) {
      const data = await cjRequest("/product/stock/queryByVid", { query: { vid: line.providerVariantId } });
      const stock = data?.inventory ?? data?.totalInventory ?? data?.stock;
      if (typeof stock !== "number") {
        throw cjError(
          "supplier_cj_error",
          `CJ stock for vid ${line.providerVariantId} is unknown — order refused rather than placed blind`,
        );
      }
      if (stock < line.quantity) {
        throw cjError(
          "supplier_out_of_stock",
          `CJ variant ${line.providerVariantId} has ${stock} in stock, ${line.quantity} requested`,
        );
      }
    }
    let data;
    try {
      data = await cjRequest("/shopping/order/createOrderV2", {
        method: "POST",
        body: {
          orderNumber: idempotencyKey,
          shippingCountryCode: destinationCountry,
          shippingCountry: shippingCountry ?? destinationCountry,
          shippingProvince,
          shippingCity,
          shippingCustomerName,
          shippingAddress,
          logisticName,
          fromCountryCode,
          products: lines.map(({ providerVariantId, quantity }) => ({ vid: providerVariantId, quantity })),
          payType: 3, // create order only; payment is a separate payOrder step
          isSandbox: 1, // SANDBOX ONLY — live ordering is a separate, owner-authorized change
        },
      });
    } catch (err) {
      // A failure after the request was sent may still have
      // created the CJ order: the effect is UNKNOWN, never FAILED.
      // Reconcile via getOrderStatus before any retry.
      if (err.code === "supplier_cj_unreachable") {
        throw cjError("supplier_order_unknown_effect", `CJ createOrder outcome unknown (network failure): ${err.message} — reconcile via getOrderStatus before retrying`);
      }
      throw err;
    }
    if (!data?.orderId) {
      throw cjError("supplier_cj_error", "CJ createOrderV2 returned no orderId");
    }
    const result = {
      providerOrderId: String(data.orderId),
      externalNumber: String(data.orderNumber ?? idempotencyKey),
      effect: "created",
      status: String(data.orderStatus ?? "created"),
    };
    orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
    byIdempotency.set(idempotencyKey, result.providerOrderId);
    return supplierOrderResultSchema.parse(result);
  };

  // Sandbox-only payment simulation. There is no documented
  // standalone live-pay call; live payment (balance payType=2 /
  // makeup bills) is owner-authorized separate work.
  adapter.payOrder = async ({ providerOrderId, amountMinor, currency = "USD" } = {}) => {
    const data = await cjRequest("/shopping/sandbox/simulatePay", {
      method: "POST",
      body: { orderId: providerOrderId },
    });
    if (!data && data !== null) {
      throw cjError("supplier_cj_error", `CJ sandbox simulatePay failed for order ${providerOrderId}`);
    }
    return {
      paid: true,
      paymentReference: `CJ-SANDBOX-PAY-${providerOrderId}`,
      providerOrderId,
      amountMinor,
      currency,
      sandbox: true,
    };
  };

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const data = await cjRequest("/shopping/order/getOrderDetail", { query: { orderId: providerOrderId } });
    if (!data) throw cjError("supplier_order_not_found", `no such CJ order: ${providerOrderId}`);
    return { providerOrderId, status: String(data.orderStatus ?? data.status ?? "unknown") };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const data = await cjRequest("/shopping/order/getOrderDetail", { query: { orderId: providerOrderId } });
    if (!data) throw cjError("supplier_order_not_found", `no such CJ order: ${providerOrderId}`);
    if (!data.trackNumber) return [];
    return [
      {
        event: "tracking_available",
        at: data.shippingTime ?? data.updateTime ?? null,
        providerOrderId,
        trackingNumber: data.trackNumber,
        carrier: data.trackingProvider ?? null,
        trackingUrl: data.trackingUrl ?? null,
      },
    ];
  };

  adapter.cancelOrder = async ({ providerOrderId }) => {
    // Only CREATED / IN_CART orders can be deleted via the API.
    // A CJ order already CANCELLED reports as already cancelled
    // without a delete call; anything later-state is refused by
    // CJ and that error surfaces as-is.
    const status = await adapter.getOrderStatus({ providerOrderId });
    if (status.status === "CANCELLED") {
      return { providerOrderId, status: "cancelled", alreadyCancelled: true };
    }
    await cjRequest("/shopping/order/deleteOrder", { method: "DELETE", query: { orderId: providerOrderId } });
    return { providerOrderId, status: "cancelled", alreadyCancelled: false };
  };

  // Returns/disputes go through CJ Ticket APIs, not in the
  // verified API 2.0 surface.
  adapter.openDispute = async () => {
    throw cjError(
      "supplier_dispute_unsupported",
      "CJ returns/disputes go through CJ Ticket APIs, which are not part of the verified API 2.0 surface — dispute is unsupported, never faked",
    );
  };

  return adapter;
}
