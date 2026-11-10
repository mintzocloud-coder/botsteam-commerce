// @botsteam-commerce/commerce-core — Newegg Marketplace client.
//
// Built against the official Newegg Marketplace API docs at
// developer.newegg.com, verified 2026-11-10. Base URLs:
//   Newegg.com:        https://api.newegg.com/marketplace/
//   NeweggBusiness.com: https://api.newegg.com/marketplace/b2b/
//   Newegg.ca:         https://api.newegg.com/marketplace/can/
// Auth: every request sends headers `Authorization: <apiKey>`
// and `SecretKey: <secretKey>`, with the 4-character Seller ID
// as the `sellerid` query parameter. API key + secret key come
// from the Seller Portal (Settings > Data Feed Settings > API
// Settings, admin only) or datafeeds@newegg.com. Non-Elite
// sellers get 20% of Elite call limits; credentials deactivate
// after 90 days with no calls. URLs are lowercase except the
// Seller ID; all datetimes are Pacific Standard Time; TLS 1.2+.
//
// MOCK-VERIFIED ONLY: this client is proven against mocked
// Newegg responses, never a live call. There is NO public
// sandbox: the official SDKs' Simulation Mode runs locally
// inside the SDK test project and never touches Newegg's
// servers. Every capability stays 'planned' in the registry
// (marketplace-connectors.mjs) until an owner-side seller
// account + API keys verify it live (BLOCKED_EXTERNAL).
//
// CREDENTIALS: the client NEVER reads env or the vault.
// Callers pass credentials via options (vault refs are
// resolved by the caller). With no sellerId/apiKey/secretKey
// the factory throws marketplace_newegg_not_configured —
// never a fake client.
//
// MONEY: integer minor units only. Newegg prices are USD
// decimals; conversion uses DECIMAL-STRING parsing (never
// float math on money). A price Newegg does not return is
// null — never priced 0, never guessed. Unknowns stay unknown
// (null + named reason), never zero.
//
// METHODS — NORMALIZED (response shape verified in the docs):
//   - getInventory: POST /contentmgmt/item/inventory — returns
//     InventoryResult { SellerID, ItemNumber, SellerPartNumber,
//     FulfillmentOption, Active, AvailableQuantity,
//     WarehouseAllocation }. 10,000 req/hr (B2B/CAN page).
//   - getPrice: POST /contentmgmt/item/price — returns
//     PriceResult { SellingPrice, MAP, MSRP, ... }.
//     10,000 req/hr (B2B/CAN page).
//
// METHODS — PASSTHROUGH (URL + verb verified, response field
// names NOT verified from the docs read, so the parsed body
// is returned as `raw` instead of a normalized shape that
// would be guesswork):
//   - getOrderStatus: GET /ordermgmt/orderstatus/orders/{n}
//   - getOrderInfo: PUT /ordermgmt/order/orderinfo
//     (OperationType GetOrderInfoRequest; versions to 315)
//   - shipOrder: PUT /ordermgmt/orderstatus/orders/{n}
//     (Action 2 = ship; version 304)
//   - getSettlementSummary: PUT /reportmgmt/report/result
//     (OperationType SettlementSummaryReportRequest; version
//     308; 500 req/hr) — reporting only; payouts are weekly
//     Net-15 ACH via the Seller Portal, no payout API.
//   - getRmaList: PUT /reportmgmt/report/result
//     (OperationType RMAListReportRequest; version 320;
//     500 req/hr; PageSize max 100).
//
// METHODS NOT COVERED (named error, never fabricated data):
//   - createItem: item creation / listing-detail updates go
//     through DataFeed Management (SubmitFeed, ITEM_DATA) —
//     there is no direct REST create endpoint ->
//     marketplace_newegg_unsupported.
//   - submitRma: RMA Management lists Submit/Edit/Process/Get
//     RMA + courtesy refunds, but the request URL/verb/body
//     were not verified from the public docs read ->
//     marketplace_newegg_unsupported.
//   - updateInventory / updatePrice: the endpoints exist
//     (Update Item Inventory, Update Item Price) but their
//     request bodies were not verified from the docs read —
//     NOT BUILT, rather than built on a guessed body.
//   - Sponsored Ads Management (campaign/group/product/
//     keyword + performance reports) is a separate surface
//     and is NOT in this client; the registry records ads as
//     'planned'.
//
// RATE LIMITS (per the docs pages read): contentmgmt
// 10,000 req/hr; order endpoints 1,000 req/hr; report
// endpoints 500 req/hr; some datafeed submits 1,000 req/min.
// Non-Elite sellers get 20% of Elite limits. 429 on
// exhaustion. This client does NOT throttle by default
// (throttleMs, injectable — tests pass 0); callers must
// stay inside the per-endpoint hourly budget.

export const NEWEGG_BASE_URL = "https://api.newegg.com/marketplace";

export const NEWEGG_PLATFORMS = ["com", "b2b", "can"];

// Newegg USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). "20.92" -> 2092,
// "7.255" -> 726 (half-up on the third decimal), 6.2 -> 620.
// Returns null when the value carries no price at all.
export function neweggUsdToMinor(value) {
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

function neweggError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toInt(value, field) {
  // Number("") is 0 and Number(null) is 0 — an absent quantity
  // must stay unknown, never silently become 0.
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    throw neweggError(
      "marketplace_newegg_error",
      `Newegg response carries no usable integer for ${field} (got ${JSON.stringify(value)}) — unknown, never guessed`,
    );
  }
  const num = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw neweggError(
      "marketplace_newegg_error",
      `Newegg response carries no usable integer for ${field} (got ${JSON.stringify(value)}) — unknown, never guessed`,
    );
  }
  return num;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createNeweggMarketplaceClient(options = {}) {
  const {
    sellerId = null,
    apiKey = null,
    secretKey = null,
    platform = "com",
    baseUrl = NEWEGG_BASE_URL,
    fetchImpl = globalThis.fetch,
    throttleMs = 0,
  } = options;

  if (!sellerId || !apiKey || !secretKey) {
    throw neweggError(
      "marketplace_newegg_not_configured",
      "Newegg client needs sellerId, apiKey (Authorization) and secretKey passed via options — credentials are resolved by the caller, never read from env/vault by the client",
    );
  }
  if (!NEWEGG_PLATFORMS.includes(platform)) {
    throw neweggError(
      "marketplace_newegg_not_configured",
      `Newegg platform must be one of ${NEWEGG_PLATFORMS.join(", ")}, got ${platform}`,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw neweggError("marketplace_newegg_not_configured", "Newegg client needs a fetch implementation");
  }

  let lastRequestAt = 0;
  const client = { provider: "newegg", platform, sellerId };

  // B2B/CAN contentmgmt + report/order calls carry version=304;
  // the Newegg.com inventory/price examples carry no version.
  function pathFor(path, { version = null } = {}) {
    const prefix = platform === "com" ? "" : `/${platform}`;
    const query = `sellerid=${encodeURIComponent(sellerId)}${version ? `&version=${version}` : ""}`;
    return `${baseUrl}${prefix}/${path}?${query}`;
  }

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  async function rawRequest(url, { method = "POST", body = null } = {}) {
    await throttle();
    const headers = {
      Authorization: apiKey,
      SecretKey: secretKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw neweggError("marketplace_newegg_unreachable", `Newegg request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    return { status: response.status, payload };
  }

  function checkSuccess(status, payload, label) {
    // Newegg JSON failures arrive as an array of { Code, Message }
    // (e.g. [{ Code: "CT002", Message: "Invalid SellerPartNumber" }]).
    if (Array.isArray(payload) && payload.length > 0 && payload[0]?.Code) {
      const { Code, Message } = payload[0];
      if (Code === "CT010" || Code === "CT026") {
        throw neweggError(
          "marketplace_newegg_item_not_found",
          `Newegg ${label} failed (code ${Code}): ${Message ?? "item not found"} — never guessed`,
        );
      }
      throw neweggError("marketplace_newegg_error", `Newegg ${label} failed (code ${Code}): ${Message ?? "unknown error"}`);
    }
    if (status === 429) {
      throw neweggError("marketplace_newegg_rate_limited", `Newegg ${label} rate-limited (HTTP 429) — retry within the per-endpoint hourly budget`);
    }
    if (status < 200 || status >= 300) {
      throw neweggError("marketplace_newegg_error", `Newegg ${label} failed (HTTP ${status})`);
    }
    if (payload === null || payload === undefined) {
      throw neweggError("marketplace_newegg_error", `Newegg ${label} returned an unparseable response`);
    }
    return payload;
  }

  async function neweggRequest(url, opts, label) {
    const { status, payload } = await rawRequest(url, opts);
    return checkSuccess(status, payload, label);
  }

  function inventoryBody(sellerPartNumber, type = 1) {
    return { Type: String(type), Value: String(sellerPartNumber) };
  }

  // ---- health --------------------------------------------------
  // Config-only by default: no Newegg endpoint exists that
  // verifies credentials without a known item, and the SDKs'
  // "Verify API Service Status" operation URL was not verified
  // from the public docs read, so it is not invented here.
  // With a probe Seller Part# this performs a real inventory
  // read instead.
  client.health = async ({ probeSellerPartNumber = null } = {}) => {
    const started = Date.now();
    if (!probeSellerPartNumber) {
      return { ok: true, provider: "newegg", platform, checked: "config", latencyMs: Date.now() - started };
    }
    await client.getInventory({ sellerPartNumber: probeSellerPartNumber });
    return { ok: true, provider: "newegg", platform, checked: "inventory", latencyMs: Date.now() - started };
  };

  // ---- inventory + price (normalized) --------------------------
  client.getInventory = async ({ sellerPartNumber, type = 1 } = {}) => {
    if (!sellerPartNumber) {
      throw neweggError("marketplace_newegg_error", "getInventory needs a sellerPartNumber");
    }
    const version = platform === "com" ? null : 304;
    const data = await neweggRequest(
      pathFor("contentmgmt/item/inventory", { version }),
      { method: "POST", body: inventoryBody(sellerPartNumber, type) },
      "getInventory",
    );
    const warehouses = [];
    const rawWarehouses = data.WarehouseAllocation?.Warehouse;
    const list = Array.isArray(rawWarehouses) ? rawWarehouses : rawWarehouses ? [rawWarehouses] : [];
    for (const w of list) {
      warehouses.push({ code: String(w.WarehouseCode), quantity: toInt(w.Quantity, "Warehouse.Quantity") });
    }
    return {
      sellerPartNumber: String(data.SellerPartNumber ?? sellerPartNumber),
      itemNumber: data.ItemNumber ? String(data.ItemNumber) : null,
      active: data.Active === 1 || data.Active === "1",
      availableQuantity: toInt(data.AvailableQuantity, "AvailableQuantity"),
      fulfillmentOption: data.FulfillmentOption === undefined ? null : String(data.FulfillmentOption),
      warehouses,
    };
  };

  client.getPrice = async ({ sellerPartNumber, type = 1 } = {}) => {
    if (!sellerPartNumber) {
      throw neweggError("marketplace_newegg_error", "getPrice needs a sellerPartNumber");
    }
    const version = platform === "com" ? null : 304;
    const data = await neweggRequest(
      pathFor("contentmgmt/item/price", { version }),
      { method: "POST", body: inventoryBody(sellerPartNumber, type) },
      "getPrice",
    );
    return {
      sellerPartNumber: String(data.SellerPartNumber ?? sellerPartNumber),
      itemNumber: data.ItemNumber ? String(data.ItemNumber) : null,
      active: data.Active === 1 || data.Active === "1",
      sellingPriceMinor: neweggUsdToMinor(data.SellingPrice),
      msrpMinor: neweggUsdToMinor(data.MSRP),
      mapMinor: neweggUsdToMinor(data.MAP),
      freeShipping: data.EnableFreeShipping === 1 || data.EnableFreeShipping === "1",
      onPromotion: data.OnPromotion === undefined || data.OnPromotion === null ? null : String(data.OnPromotion),
      shipByNewegg: data.ShipByNewegg === 1 || data.ShipByNewegg === "1",
    };
  };

  // ---- orders + reports (passthrough: URL + verb verified,
  // response field names not verified — raw body returned) ------
  client.getOrderStatus = async ({ orderNumber } = {}) => {
    if (!orderNumber) {
      throw neweggError("marketplace_newegg_error", "getOrderStatus needs an orderNumber");
    }
    const raw = await neweggRequest(
      pathFor(`ordermgmt/orderstatus/orders/${encodeURIComponent(String(orderNumber))}`),
      { method: "GET" },
      "getOrderStatus",
    );
    return { orderNumber: String(orderNumber), raw };
  };

  client.getOrderInfo = async ({ version = 315, request = {} } = {}) => {
    const raw = await neweggRequest(
      pathFor("ordermgmt/order/orderinfo", { version }),
      { method: "PUT", body: { OperationType: "GetOrderInfoRequest", ...request } },
      "getOrderInfo",
    );
    return { raw };
  };

  // Action 2 = ship. The shipment body beyond Action/SellerID/
  // SONumber (carrier, tracking, per-item SellerPartNumber) is
  // passed through as given — its exact field set was not
  // verified beyond the docs' Ship Order example, so callers
  // supply it and the raw response is returned.
  client.shipOrder = async ({ orderNumber, shipment = {} } = {}) => {
    if (!orderNumber) {
      throw neweggError("marketplace_newegg_error", "shipOrder needs an orderNumber");
    }
    const raw = await neweggRequest(
      pathFor(`ordermgmt/orderstatus/orders/${encodeURIComponent(String(orderNumber))}`, { version: 304 }),
      {
        method: "PUT",
        body: { Action: 2, SellerID: sellerId, SONumber: orderNumber, ...shipment },
      },
      "shipOrder",
    );
    return { orderNumber: String(orderNumber), raw };
  };

  client.getSettlementSummary = async ({ version = 308, request = {} } = {}) => {
    const raw = await neweggRequest(
      pathFor("reportmgmt/report/result", { version }),
      { method: "PUT", body: { OperationType: "SettlementSummaryReportRequest", PageSize: 100, ...request } },
      "getSettlementSummary",
    );
    return { raw };
  };

  client.getRmaList = async ({ version = 320, request = {} } = {}) => {
    const raw = await neweggRequest(
      pathFor("reportmgmt/report/result", { version }),
      { method: "PUT", body: { OperationType: "RMAListReportRequest", PageSize: 100, ...request } },
      "getRmaList",
    );
    return { raw };
  };

  // ---- not covered: named errors, never fabricated data -------
  client.createItem = async () => {
    throw neweggError(
      "marketplace_newegg_unsupported",
      "Newegg item creation / listing-detail updates go through DataFeed Management (SubmitFeed, ITEM_DATA) — there is no direct REST create endpoint; createItem is unsupported, never faked",
    );
  };

  client.submitRma = async () => {
    throw neweggError(
      "marketplace_newegg_unsupported",
      "RMA Management lists Submit RMA, but its request URL/verb/body were not verified from the public docs read — submitRma is unsupported, never faked",
    );
  };

  return client;
}
