// @botsteam-commerce/commerce-core — Bonanza marketplace
// client (Bonapitit API).
//
// Built against the official Bonanza API docs at
// api.bonanza.com, verified 2026-11-10. Two POST endpoints,
// one per request class, JSON body named <Method>Request,
// response named <Method>Response:
//   standard (search/lookup): https://api.bonanza.com/api_requests/standard_request
//     header: X-BONANZLE-API-DEV-NAME (dev ID only)
//   secure (account/item editing): https://api.bonanza.com/api_requests/secure_request
//     headers: X-BONANZLE-API-DEV-NAME + X-BONANZLE-API-CERT-NAME
// Auth: a Bonanza developer account is applied for at
// api.bonanza.com/accounts/new and approved usually within
// 1-2 business days; the approval email carries the dev ID
// and cert ID. Writes act on behalf of a seller through a
// user token: fetchToken returns authToken +
// authenticationURL, the seller visits the URL to verify, and
// the verified token is sent as
// requesterCredentials.bonanzleAuthToken. Tokens expire 1 year
// after receipt or when the user deactivates them. All secure
// methods except fetchToken and getBoothItems (for_sale only)
// require the user token.
//
// NO SANDBOX: no sandbox host, flag, or test mode appears
// anywhere in the public Bonapitit docs — unlike CJ's
// isSandbox=1. Every write this client sends is therefore a
// LIVE Bonanza operation. The factory is READ-ONLY by default:
// createListing / updatePriceQuantity / completeSale throw
// bonanza_live_write_not_authorized unless the caller passes
// allowLiveWrites: true — an explicit, owner-authorized
// opt-in, never a default. Mocked tests pass it; nothing in
// this repo ever calls a write without it.
//
// CREDENTIALS: the client NEVER reads env or the vault.
// Callers pass devId / certId / authToken via options (vault
// refs are resolved by the caller). With no devId the factory
// throws bonanza_adapter_not_configured — never a fake client.
//
// MONEY: integer minor units only. Bonanza prices are USD
// doubles; conversion uses DECIMAL-STRING parsing (never float
// math on money). An item with no price is SKIPPED and
// recorded in adapter.skippedItems — never priced 0, never
// guessed. Search results carry no quantity field in the
// docs, so search items report quantity: null (unknown),
// never 0.
//
// RESPONSE SHAPE: every method returns ack (Success /
// Failure / Warning) and errorMessage when ack is not
// Success, inside the <Method>Response object. A Failure
// surfaces as bonanza_api_error with the docs' error type +
// message. The ack/error placement inside the response
// object is per the docs' "Standard Output Fields" tables;
// live verification must still confirm it (BLOCKED_EXTERNAL).
//
// RATE LIMITS: Bonanza publishes NO numeric rate limit in
// the public docs. The best-practices page says failed
// requests contribute to a daily call quota (number not
// published). The client therefore sends no throttle by
// default (throttleMs, injectable / overridable) and never
// retries a failed request. Pagination caps are documented
// and enforced client-side: search 100/page, 100 pages,
// 10,000 items max; getBoothItems 500/page; updateInventory
// 99 items synchronous (>99 goes async — refused here with a
// named error, never silently queued).
//
// METHODS NOT COVERED BY THE VERIFIED DOCS (named error,
// never fabricated data):
//   - getSettlement: no settlement/payout API in the
//     Bonapitit reference list (getBoothStats is per-day
//     booth statistics, not settlement) ->
//     bonanza_settlement_unsupported.
//   - createAd: no ads API in the reference list ->
//     bonanza_ads_unsupported.
//   - openReturn / cancelOrder: no returns/RMA API and no
//     order-cancellation endpoint in the reference list ->
//     bonanza_returns_unsupported /
//     bonanza_cancel_unsupported.
//   - reviseListing / endListing / getBoothStats: the methods
//     exist in the reference list, but their request shapes
//     were NOT read from the docs pages verified for this
//     build — NOT built rather than built on a guessed shape.
//     Add them only after reading their reference pages.
//
// This client is verified against MOCKED Bonanza responses
// only. Live verification is BLOCKED_EXTERNAL on the owner:
// an approved Bonanza developer account + a seller-verified
// user token. Until then every registry capability stays
// 'planned' / 'not_supported' (see
// ./marketplace-connectors.mjs).

export const BONANZA_STANDARD_URL = "https://api.bonanza.com/api_requests/standard_request";
export const BONANZA_SECURE_URL = "https://api.bonanza.com/api_requests/secure_request";

export const BONANZA_ORDER_STATUSES = [
  "Active",
  "Cancelled",
  "Completed",
  "Incomplete",
  "InProcess",
  "Invoiced",
  "Proposed",
  "Shipped",
];

export const BONANZA_CARRIERS = ["usps", "ups", "fedex", "other"];

export const BONANZA_BOOTH_ITEM_STATUSES = ["for_sale", "ready_to_post", "missing_fields", "reserved", "sold"];

// Bonanza USD doubles -> integer minor units, by decimal-string
// parsing only (never float math on money). "12.34" -> 1234,
// "7.255" -> 726 (half-up on the third decimal), 6.2 -> 620.
// Returns null when the value carries no price at all.
export function bonanzaUsdToMinor(value) {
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

// Integer minor units -> USD dollars as a JSON number with at
// most two decimals (the API's price fields are doubles).
export function bonanzaMinorToUsd(minor) {
  return Number((minor / 100).toFixed(2));
}

function bonanzaError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function createBonanzaMarketplaceAdapter(options = {}) {
  const {
    devId = null,
    certId = null,
    authToken = null,
    boothId = null,
    baseStandardUrl = BONANZA_STANDARD_URL,
    baseSecureUrl = BONANZA_SECURE_URL,
    fetchImpl = globalThis.fetch,
    throttleMs = 0,
    allowLiveWrites = false,
  } = options;

  if (!devId) {
    throw bonanzaError(
      "bonanza_adapter_not_configured",
      "Bonanza client needs a devId (Bonapitit developer ID) passed via options — credentials are resolved by the caller, never read from env/vault by the client",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw bonanzaError("bonanza_adapter_not_configured", "Bonanza client needs a fetch implementation");
  }

  let lastRequestAt = 0;
  const adapter = { provider: "bonanza", sandbox: false, liveWritesAllowed: allowLiveWrites, skippedItems: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  function requireCertId() {
    if (!certId) {
      throw bonanzaError(
        "bonanza_adapter_not_configured",
        "Bonanza secure calls need a certId (Bonapitit certificate ID) passed via options — credentials are resolved by the caller, never read from env/vault by the client",
      );
    }
  }

  function requireAuthToken() {
    if (!authToken) {
      throw bonanzaError(
        "bonanza_auth_token_required",
        "This Bonanza call needs a seller-verified user token (fetchToken + seller verification at the authenticationURL) passed via options — the client never fetches or verifies tokens itself",
      );
    }
  }

  function requireLiveWrites() {
    if (!allowLiveWrites) {
      throw bonanzaError(
        "bonanza_live_write_not_authorized",
        "Bonanza publishes no sandbox, so this write would be a LIVE operation — pass allowLiveWrites: true only with explicit owner authorization",
      );
    }
  }

  // One Bonanza call: POST { <Method>Request: body } to the
  // standard or secure endpoint, unwrap <Method>Response,
  // and fail on ack != Success or an errorMessage. Never
  // retries a failed request (failed requests count against
  // Bonanza's unpublished daily call quota).
  async function bonanzaRequest(method, { secure = false, needsToken = false, body = {} } = {}) {
    if (secure) requireCertId();
    if (needsToken) requireAuthToken();
    await throttle();
    const url = secure ? baseSecureUrl : baseStandardUrl;
    const headers = { "Content-Type": "application/json", "X-BONANZLE-API-DEV-NAME": devId };
    if (secure) headers["X-BONANZLE-API-CERT-NAME"] = certId;
    const payload = { [`${method}Request`]: needsToken ? { requesterCredentials: { bonanzleAuthToken: authToken }, ...body } : body };
    let response;
    try {
      response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload) });
    } catch (err) {
      throw bonanzaError("bonanza_unreachable", `Bonanza request failed before a response: ${err.message}`);
    }
    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (response.status !== 200 || parsed === null || typeof parsed !== "object") {
      throw bonanzaError("bonanza_api_error", `Bonanza ${method} failed (HTTP ${response.status}) with an unreadable response`);
    }
    const data = parsed[`${method}Response`] ?? parsed;
    const errors = data?.errorMessage?.error;
    if (Array.isArray(errors) && errors.length > 0) {
      const first = errors[0];
      throw bonanzaError(
        "bonanza_api_error",
        `Bonanza ${method} failed (${first.type ?? "unknown error"}): ${first.message ?? "no message"}`,
      );
    }
    if (data?.ack && data.ack !== "Success") {
      throw bonanzaError("bonanza_api_error", `Bonanza ${method} failed (ack ${data.ack})`);
    }
    return data;
  }

  // One Bonanza item, from either response shape the docs
  // show: getBoothItems/getSingleItem carry flat currentPrice
  // + quantity; findItemsByKeywords carries
  // sellingStatus.currentPrice (+ listingInfo.buyItNowPrice)
  // and no quantity. A missing price skips the item (recorded
  // in adapter.skippedItems); a missing quantity stays null
  // (unknown), never 0.
  function mapItem(raw) {
    const itemId = String(raw.itemId ?? raw.itemID ?? "");
    const priceMinor = bonanzaUsdToMinor(
      raw.currentPrice ?? raw.sellingStatus?.currentPrice ?? raw.listingInfo?.buyItNowPrice ?? null,
    );
    if (priceMinor === null) {
      adapter.skippedItems.push({ itemId, reason: "bonanza_item_no_price" });
      return null;
    }
    if (priceMinor < 0) {
      adapter.skippedItems.push({ itemId, reason: "bonanza_item_negative_price" });
      return null;
    }
    const quantity = typeof raw.quantity === "number" ? raw.quantity : null;
    return {
      itemId,
      title: raw.title ?? itemId,
      priceMinor,
      currency: "USD",
      quantity,
      listingStatus: raw.listingStatus ?? raw.sellingStatus?.sellingState ?? null,
      sku: raw.sku ?? null,
      categoryId: raw.primaryCategory?.categoryId != null ? String(raw.primaryCategory.categoryId) : null,
      categoryName: raw.primaryCategory?.categoryName ?? null,
    };
  }

  function mapItems(rawItems) {
    adapter.skippedItems = [];
    const items = [];
    for (const raw of rawItems ?? []) {
      const mapped = mapItem(raw);
      if (mapped) items.push(mapped);
    }
    return items;
  }

  // ---- reads ---------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    const { items } = await adapter.searchItems({ keywords: "test", page: 1, size: 1 });
    return { ok: true, provider: "bonanza", latencyMs: Date.now() - started, probeItems: items.length };
  };

  adapter.searchItems = async ({ keywords, page = 1, size = 20, sortOrder = null } = {}) => {
    if (typeof keywords !== "string" || keywords.trim().length === 0) {
      throw bonanzaError("bonanza_search_keywords_required", "searchItems needs non-empty keywords (Bonanza searches item titles)");
    }
    const data = await bonanzaRequest("findItemsByKeywords", {
      body: {
        keywords: keywords.trim(),
        paginationInput: {
          entriesPerPage: clampInt(size, 1, 100, 20),
          pageNumber: clampInt(page, 1, 100, 1),
        },
        ...(sortOrder ? { sortOrder } : {}),
      },
    });
    const rawItems = data?.searchResult?.item ?? [];
    const list = Array.isArray(rawItems) ? rawItems : [rawItems];
    return {
      items: mapItems(list),
      total: data?.paginationOutput?.totalEntries ?? list.length,
      page: data?.paginationOutput?.pageNumber ?? clampInt(page, 1, 100, 1),
    };
  };

  adapter.getItem = async ({ itemId }) => {
    if (!itemId) throw bonanzaError("bonanza_item_id_required", "getItem needs an itemId");
    const data = await bonanzaRequest("getSingleItem", { body: { itemId: String(itemId) } });
    const raw = data?.item ?? data;
    if (!raw || (raw.itemId ?? raw.itemID) === undefined) {
      throw bonanzaError("bonanza_item_not_found", `no such Bonanza item: ${itemId}`);
    }
    adapter.skippedItems = [];
    const mapped = mapItem(raw);
    if (!mapped) {
      throw bonanzaError("bonanza_item_no_price", `Bonanza item ${itemId} carries no price (unknown, never guessed)`);
    }
    return mapped;
  };

  adapter.listBoothItems = async ({ boothId: booth = boothId, itemStatus = ["for_sale"], page = 1, itemsPerPage = 20 } = {}) => {
    if (!booth) {
      throw bonanzaError("bonanza_booth_required", "listBoothItems needs a boothId (Bonanza booth URL identifier or ID) passed via options or per call");
    }
    const statuses = Array.isArray(itemStatus) ? itemStatus : [itemStatus];
    for (const status of statuses) {
      if (!BONANZA_BOOTH_ITEM_STATUSES.includes(status)) {
        throw bonanzaError("bonanza_invalid_item_status", `unknown Bonanza booth item status: ${status}`);
      }
    }
    // Only the for_sale status is readable without a user
    // token; every other status needs one (docs, getBoothItems).
    const needsToken = !statuses.every((s) => s === "for_sale");
    const data = await bonanzaRequest("getBoothItems", {
      secure: true,
      needsToken,
      body: {
        boothId: String(booth),
        itemStatus: statuses,
        itemsPerPage: clampInt(itemsPerPage, 1, 500, 20),
        page: clampInt(page, 1, 100, 1),
      },
    });
    const rawItems = data?.items ?? [];
    const list = Array.isArray(rawItems) ? rawItems : [rawItems];
    return {
      items: mapItems(list),
      total: data?.totalEntries ?? list.length,
      page: data?.currentPage ?? clampInt(page, 1, 100, 1),
    };
  };

  // ---- writes (LIVE — gated by allowLiveWrites) ---------------

  adapter.createListing = async ({ title, priceMinor, quantity = 1, categoryId, sku = null, description = null, allowForSale = true } = {}) => {
    requireLiveWrites();
    if (typeof title !== "string" || title.trim().length === 0) {
      throw bonanzaError("bonanza_listing_field_missing", "createListing needs a title");
    }
    if (title.length > 80) {
      throw bonanzaError("bonanza_listing_field_missing", `createListing title is ${title.length} chars; Bonanza allows at most 80`);
    }
    if (!Number.isInteger(priceMinor) || priceMinor < 0) {
      throw bonanzaError("bonanza_listing_field_missing", "createListing needs a non-negative integer priceMinor (USD minor units)");
    }
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw bonanzaError("bonanza_listing_field_missing", "createListing needs an integer quantity of at least 1");
    }
    if (categoryId === undefined || categoryId === null || String(categoryId).length === 0) {
      throw bonanzaError("bonanza_listing_field_missing", "createListing needs a categoryId (title, category and price are required for an item to sell)");
    }
    const data = await bonanzaRequest("addFixedPriceItem", {
      secure: true,
      needsToken: true,
      body: {
        item: {
          title,
          price: bonanzaMinorToUsd(priceMinor),
          quantity,
          primaryCategory: { categoryId: Number(categoryId) },
          ...(sku ? { sku } : {}),
          ...(description ? { description } : {}),
          allowForSale,
        },
      },
    });
    // A booth with more than 40k items processes the add
    // asynchronously: { resultMessage: "Item queued for addition", success: true }.
    if (data?.success === true && data?.resultMessage === "Item queued for addition") {
      return { itemId: null, queued: true };
    }
    const itemId = data?.itemId ?? data?.itemID;
    if (itemId === undefined || itemId === null) {
      throw bonanzaError("bonanza_api_error", "Bonanza addFixedPriceItem returned no itemId");
    }
    return { itemId: String(itemId), queued: false };
  };

  adapter.updatePriceQuantity = async ({ updates = [] } = {}) => {
    requireLiveWrites();
    if (!Array.isArray(updates) || updates.length === 0) {
      throw bonanzaError("bonanza_update_empty", "updatePriceQuantity needs at least one update ({ itemId, priceMinor?, quantity? })");
    }
    if (updates.length > 99) {
      throw bonanzaError(
        "bonanza_update_too_large",
        `updatePriceQuantity got ${updates.length} items; Bonanza updates at most 99 synchronously (more triggers an async update, which this client refuses rather than silently queueing)`,
      );
    }
    const mapped = {};
    for (const update of updates) {
      if (!update.itemId) throw bonanzaError("bonanza_update_field_missing", "every updatePriceQuantity entry needs an itemId");
      const entry = {};
      if (update.priceMinor !== undefined) {
        if (!Number.isInteger(update.priceMinor) || update.priceMinor < 0) {
          throw bonanzaError("bonanza_update_field_missing", `updatePriceQuantity priceMinor for ${update.itemId} must be a non-negative integer`);
        }
        entry.price = bonanzaMinorToUsd(update.priceMinor);
      }
      if (update.quantity !== undefined) {
        if (!Number.isInteger(update.quantity) || update.quantity < 0) {
          throw bonanzaError("bonanza_update_field_missing", `updatePriceQuantity quantity for ${update.itemId} must be a non-negative integer`);
        }
        entry.quantity = update.quantity;
      }
      if (Object.keys(entry).length === 0) {
        throw bonanzaError("bonanza_update_field_missing", `updatePriceQuantity entry for ${update.itemId} changes neither price nor quantity`);
      }
      mapped[String(update.itemId)] = entry;
    }
    const data = await bonanzaRequest("updateInventory", {
      secure: true,
      needsToken: true,
      body: { updates: mapped },
    });
    if (data?.resultMessage === "Updates queued") {
      return { queued: true, results: [] };
    }
    const perItem = data?.updateInventoryResponse ?? data ?? {};
    const results = Object.entries(perItem)
      .filter(([, value]) => value && typeof value === "object" && "success" in value)
      .map(([itemId, value]) => ({ itemId, success: value.success === true, message: value.message ?? null }));
    return { queued: false, results };
  };

  // ---- orders --------------------------------------------------

  adapter.getOrders = async ({ role = "seller", orderStatus = null, orderIds = null, page = 1, size = 100 } = {}) => {
    if (role !== "seller" && role !== "buyer") {
      throw bonanzaError("bonanza_invalid_order_role", `getOrders role must be "seller" or "buyer", got ${role}`);
    }
    if (orderStatus !== null && !BONANZA_ORDER_STATUSES.includes(orderStatus)) {
      throw bonanzaError("bonanza_invalid_order_status", `unknown Bonanza order status: ${orderStatus}`);
    }
    const data = await bonanzaRequest("getOrders", {
      secure: true,
      needsToken: true,
      body: {
        orderRole: role,
        ...(orderStatus ? { orderStatus } : {}),
        ...(orderIds ? { orderIDArray: orderIds.map((id) => Number(id)) } : {}),
        paginationInput: {
          entriesPerPage: clampInt(size, 1, 100, 100),
          pageNumber: clampInt(page, 1, 100, 1),
        },
      },
    });
    const rawOrders = data?.orderArray?.order ?? [];
    const list = Array.isArray(rawOrders) ? rawOrders : [rawOrders];
    const orders = list.map((o) => ({
      orderId: String(o.orderID),
      status: o.orderStatus ?? null,
      checkoutStatus: o.checkoutStatus?.status ?? null,
      amountPaidMinor: bonanzaUsdToMinor(o.amountPaid),
      amountSavedMinor: bonanzaUsdToMinor(o.amountSaved),
      buyerUserId: o.buyerUserId != null ? String(o.buyerUserId) : null,
      buyerUserName: o.buyerUserName ?? null,
      createdTime: o.createdTime ?? null,
      lines: (Array.isArray(o.itemArray?.item) ? o.itemArray.item : o.itemArray?.item ? [o.itemArray.item] : []).map((line) => ({
        itemId: String(line.itemID),
        title: line.title ?? null,
        priceMinor: bonanzaUsdToMinor(line.price),
        quantity: typeof line.quantity === "number" ? line.quantity : null,
        sku: line.sellerInventoryID != null ? String(line.sellerInventoryID) : null,
      })),
    }));
    return {
      orders,
      total: data?.paginationResult?.totalNumberOfEntries ?? orders.length,
      hasMoreOrders: data?.hasMoreOrders === true,
    };
  };

  // Mark an order shipped (with tracking) and/or leave
  // feedback. LIVE — gated by allowLiveWrites.
  adapter.completeSale = async ({ transactionId, trackingNumber = null, carrier = null, shipped = true, notes = null } = {}) => {
    requireLiveWrites();
    if (transactionId === undefined || transactionId === null) {
      throw bonanzaError("bonanza_complete_sale_field_missing", "completeSale needs a transactionId (the Bonanza order/transaction ID)");
    }
    if (carrier !== null && !BONANZA_CARRIERS.includes(carrier)) {
      throw bonanzaError("bonanza_complete_sale_field_missing", `completeSale carrier must be one of ${BONANZA_CARRIERS.join(", ")}`);
    }
    const data = await bonanzaRequest("completeSale", {
      secure: true,
      needsToken: true,
      body: {
        transactionID: Number(transactionId),
        shipped,
        ...(trackingNumber || carrier || notes
          ? {
              shipment: {
                ...(trackingNumber ? { shippingTrackingNumber: trackingNumber } : {}),
                ...(carrier ? { shippingCarrierUsed: carrier } : {}),
                ...(notes ? { notes } : {}),
              },
            }
          : {}),
      },
    });
    return {
      transactionId: String(transactionId),
      shipped,
      skippedProcessing: data?.skippedProcessing === true,
    };
  };

  // ---- NOT covered by the verified Bonapitit surface -----------

  adapter.getSettlement = async () => {
    throw bonanzaError(
      "bonanza_settlement_unsupported",
      "Bonanza's API has no settlement/payout endpoint (getBoothStats is per-day booth statistics, not settlement) — settlement is unknown, never faked",
    );
  };

  adapter.createAd = async () => {
    throw bonanzaError(
      "bonanza_ads_unsupported",
      "Bonanza's API has no ads endpoint in the public reference list — ads are unsupported, never faked",
    );
  };

  adapter.openReturn = async () => {
    throw bonanzaError(
      "bonanza_returns_unsupported",
      "Bonanza's API has no returns/RMA endpoint in the public reference list — returns are unsupported, never faked",
    );
  };

  adapter.cancelOrder = async () => {
    throw bonanzaError(
      "bonanza_cancel_unsupported",
      "Bonanza's API has no order-cancellation endpoint in the public reference list — cancellation is unsupported, never faked",
    );
  };

  return adapter;
}
