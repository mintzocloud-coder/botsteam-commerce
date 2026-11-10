// @botsteam-commerce/commerce-core — Mercado Libre marketplace
// client (sales marketplace, LatAm only).
//
// Built against the official Mercado Libre REST API docs at
// developers.mercadolibre.com, checked 2026-11-10. Base URL:
//   https://api.mercadolibre.com
// Auth: OAuth 2.0 Authorization Code flow. App created in the
// Mercado Libre DevCenter (client id + secret); the seller
// authorizes the app; code exchanged at POST /oauth/token for an
// access token (6 hours) + refresh token (6 months). Every call
// sends `Authorization: Bearer <access_token>`. There is no
// granular scope list in the public docs — the app carries read /
// write permissions; Mercado Ads needs an additional advertising
// scope + an active ads account.
//
// SITES (country-specific; every listing/order belongs to one):
//   MLA Argentina (ARS) · MLB Brazil (BRL) · MLM Mexico (MXN) ·
//   MLC Chile (CLP) · MCO Colombia (COP) · MPE Peru (PEN) ·
//   MLU Uruguay (UYU). Money stays integer minor units per
//   currency; the API returns decimal prices with a currency_id
//   and this client converts by decimal-string parsing only.
//
// NO SANDBOX: Mercado Libre publishes no sandbox host. Testing
// uses test users — real accounts on the production API (10 per
// app, ever, non-deletable; test listings must be titled
// "Test item - Do not offer"). This client therefore NEVER makes
// a live call on its own: it is verified against MOCKED responses
// only, and every write (updateItem) is a mocked-test-only path
// until an owner-side LatAm seller account + validated app exists
// (BLOCKED_EXTERNAL). A freshly created app can call /users/me,
// its own items and the catalog/product API, but /items/{id} and
// /sites/{site}/search return 403 access_denied until the app is
// validated by Mercado Libre — that gate is named in the error
// mapping below, not worked around.
//
// CREDENTIALS: the client NEVER reads env or the vault. Callers
// pass an accessToken via options (vault refs are resolved by the
// caller). With no accessToken the factory throws
// mercadolibre_not_configured — never a fake client. Token
// refresh needs the app client_secret and is the caller's job;
// this client does not store or refresh tokens.
//
// MONEY: integer minor units only. ML prices are decimals in the
// site currency; conversion uses DECIMAL-STRING parsing (never
// float math on money). An item with no price from ML is returned
// with priceMinor null — never priced 0, never guessed. Unknowns
// stay unknown (null + named reason), never zero.
//
// METHODS NOT COVERED (named error, never fabricated data):
//   - Ads: Mercado Ads campaign endpoints exist but their exact
//     shapes were not verified from the official docs in this
//     pass, and they need an advertising scope + active ads
//     account -> mercadolibre_ads_unsupported.
//   - Settlement/payouts: payouts run through Mercado Pago, a
//     separate API with its own app — not this client ->
//     mercadolibre_settlement_unsupported.
//   - Returns/RMA: the claims/mediations + returns surface was
//     not verified to an endpoint shape in this pass ->
//     mercadolibre_returns_unsupported.
//   - createItem: POST /items publishes a LIVE listing on the
//     production API (no sandbox); creating one is an
//     owner-authorized live action, not a mocked-client method ->
//     mercadolibre_create_item_unsupported. updateItem exists
//     only for price/stock edits of an existing item and is
//     mock-verified only.
//
// RATE LIMITS (public-doc reports, unverified live): ~1000
// requests/hour per user, with lower burst limits; X-RateLimit-*
// headers carry the quota and 429 means back off. This client
// surfaces 429 as mercadolibre_rate_limited and does not retry.

export const ML_BASE_URL = "https://api.mercadolibre.com";
export const ML_OAUTH_TOKEN_URL = "https://api.mercadolibre.com/oauth/token";
export const ML_GLOBAL_AUTH_URL = "https://global-selling.mercadolibre.com/authorization";

// Site code -> country + local currency (ISO 4217). The API
// itself returns currency_id per item; this table is only the
// documented site/currency pairing for validation.
export const ML_SITES = {
  MLA: { country: "Argentina", currency: "ARS" },
  MLB: { country: "Brazil", currency: "BRL" },
  MLM: { country: "Mexico", currency: "MXN" },
  MLC: { country: "Chile", currency: "CLP" },
  MCO: { country: "Colombia", currency: "COP" },
  MPE: { country: "Peru", currency: "PEN" },
  MLU: { country: "Uruguay", currency: "UYU" },
};

function mlError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ML decimal price -> integer minor units, by decimal-string
// parsing only (never float math on money). "123.45" -> 12345,
// "7.255" -> 726 (half-up on the third decimal), 6.2 -> 620.
// Returns null when the value carries no price at all.
export function mlDecimalToMinor(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  const negative = text.startsWith("-");
  const digits = negative ? text.slice(1) : text;
  const [intPart, fracPart = ""] = digits.split(".");
  const frac2 = (fracPart + "00").slice(0, 2);
  let minor = BigInt(intPart || "0") * 100n + BigInt(frac2);
  if (fracPart.length > 2 && fracPart[2] >= "5") minor += 1n;
  const result = Number(minor);
  return negative ? -result : result;
}

// Integer minor units -> ML decimal string ("12345" -> "123.45").
// Used for updateItem price bodies; decimal-string only.
export function mlMinorToDecimal(minor) {
  if (!Number.isInteger(minor) || minor < 0) {
    throw mlError("mercadolibre_invalid_amount", `priceMinor must be a non-negative integer, got ${String(minor)}`);
  }
  const whole = Math.trunc(minor / 100);
  const frac = String(minor % 100).padStart(2, "0");
  return `${whole}.${frac}`;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    id: raw.id ?? null,
    siteId: raw.site_id ?? null,
    title: raw.title ?? null,
    priceMinor: mlDecimalToMinor(raw.price ?? null),
    currencyId: raw.currency_id ?? null,
    availableQuantity: typeof raw.available_quantity === "number" ? raw.available_quantity : null,
    status: raw.status ?? null,
    permalink: raw.permalink ?? null,
    sellerId: raw.seller_id ?? null,
    // Raw fields the caller may need; never re-interpreted here.
    listingTypeId: raw.listing_type_id ?? null,
    condition: raw.condition ?? null,
  };
}

function normalizeOrder(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    id: raw.id ?? null,
    status: raw.status ?? null,
    dateCreated: raw.date_created ?? null,
    totalAmountMinor: mlDecimalToMinor(raw.total_amount ?? null),
    currencyId: raw.currency_id ?? null,
    buyerId: raw.buyer?.id ?? null,
    sellerId: raw.seller?.id ?? null,
    shipmentId: raw.shipping?.id ?? null,
    itemIds: Array.isArray(raw.order_items) ? raw.order_items.map((i) => i?.item?.id ?? null).filter(Boolean) : [],
  };
}

function normalizeShipment(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    id: raw.id ?? null,
    status: raw.status ?? null,
    substatus: raw.substatus ?? null,
    orderId: raw.order_id ?? null,
    logisticType: raw.logistic_type ?? null,
    trackingNumber: raw.tracking_number ?? null,
  };
}

export function createMercadoLibreClient(options = {}) {
  const {
    accessToken = null,
    siteId = "MLA",
    baseUrl = ML_BASE_URL,
    fetchImpl = globalThis.fetch,
  } = options;

  if (!accessToken) {
    throw mlError(
      "mercadolibre_not_configured",
      "Mercado Libre client needs an accessToken passed via options (OAuth 2.0, 6-hour token; refresh is the caller's job) — credentials are resolved by the caller, never read from env/vault by the client",
    );
  }
  if (!ML_SITES[siteId]) {
    throw mlError(
      "mercadolibre_not_configured",
      `Unknown Mercado Libre site_id ${String(siteId)} — expected one of ${Object.keys(ML_SITES).join(", ")}`,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw mlError("mercadolibre_not_configured", "Mercado Libre client needs a fetch implementation");
  }

  const base = String(baseUrl).replace(/\/$/, "");

  async function request(path, { method = "GET", body = null } = {}) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (response.status === 429) {
      throw mlError("mercadolibre_rate_limited", "Mercado Libre rate limit hit (429) — back off; quota is ~1000 requests/hour per user per the public docs");
    }
    if (response.status === 401 || response.status === 403) {
      const detail = data?.message ?? data?.error ?? "no detail from Mercado Libre";
      throw mlError(
        "mercadolibre_auth_error",
        `Mercado Libre refused the call (${response.status}): ${detail} — check the access token, and note a fresh app returns 403 access_denied on /items and site search until Mercado Libre validates the app`,
      );
    }
    if (!response.ok) {
      const detail = data?.message ?? data?.error ?? (text ? text.slice(0, 200) : "no detail");
      throw mlError("mercadolibre_api_error", `Mercado Libre API error ${response.status}: ${detail}`);
    }
    return data;
  }

  return {
    provider: "MercadoLibre",
    siteId,
    baseUrl: base,

    // GET /users/me — the authenticated seller's own account.
    async getMe() {
      const raw = await request("/users/me");
      return { id: raw?.id ?? null, nickname: raw?.nickname ?? null, siteId: raw?.site_id ?? null, countryId: raw?.country_id ?? null, email: raw?.email ?? null, userType: raw?.user_type ?? null };
    },

    // GET /users/{seller_id}/items/search — the seller's listings.
    async listSellerItems(sellerId, { offset = 0, limit = 50 } = {}) {
      if (!sellerId) throw mlError("mercadolibre_invalid_request", "listSellerItems needs a sellerId");
      const raw = await request(`/users/${encodeURIComponent(sellerId)}/items/search?offset=${offset}&limit=${limit}`);
      const ids = Array.isArray(raw?.results) ? raw.results : [];
      return { sellerId, total: typeof raw?.paging?.total === "number" ? raw.paging.total : ids.length, itemIds: ids };
    },

    // GET /items/{item_id} — one listing, price/stock normalized.
    // 403 on a fresh, unvalidated app is surfaced as
    // mercadolibre_auth_error by request() — never faked.
    async getItem(itemId) {
      if (!itemId) throw mlError("mercadolibre_invalid_request", "getItem needs an itemId");
      return normalizeItem(await request(`/items/${encodeURIComponent(itemId)}`));
    },

    // GET /sites/{site_id}/search?q=… — marketplace search.
    // 403 on a fresh, unvalidated app is surfaced as
    // mercadolibre_auth_error by request() — never faked.
    async searchItems({ q, site = siteId, offset = 0, limit = 50 } = {}) {
      if (!q) throw mlError("mercadolibre_invalid_request", "searchItems needs a query string q");
      if (!ML_SITES[site]) throw mlError("mercadolibre_invalid_request", `Unknown site_id ${String(site)}`);
      const raw = await request(`/sites/${site}/search?q=${encodeURIComponent(q)}&offset=${offset}&limit=${limit}`);
      const results = Array.isArray(raw?.results) ? raw.results : [];
      return {
        siteId: site,
        query: q,
        total: typeof raw?.paging?.total === "number" ? raw.paging.total : results.length,
        items: results.map(normalizeItem).filter(Boolean),
      };
    },

    // GET /orders/{order_id} — one seller order, totals normalized.
    async getOrder(orderId) {
      if (!orderId) throw mlError("mercadolibre_invalid_request", "getOrder needs an orderId");
      return normalizeOrder(await request(`/orders/${encodeURIComponent(orderId)}`));
    },

    // GET /orders/search?seller={seller_id} — the seller's orders.
    async searchOrders(sellerId, { offset = 0, limit = 50 } = {}) {
      if (!sellerId) throw mlError("mercadolibre_invalid_request", "searchOrders needs a sellerId");
      const raw = await request(`/orders/search?seller=${encodeURIComponent(sellerId)}&offset=${offset}&limit=${limit}`);
      const results = Array.isArray(raw?.results) ? raw.results : [];
      return {
        sellerId,
        total: typeof raw?.paging?.total === "number" ? raw.paging.total : results.length,
        orders: results.map(normalizeOrder).filter(Boolean),
      };
    },

    // GET /shipments/{shipment_id} — shipment status for an order.
    async getShipment(shipmentId) {
      if (!shipmentId) throw mlError("mercadolibre_invalid_request", "getShipment needs a shipmentId");
      return normalizeShipment(await request(`/shipments/${encodeURIComponent(shipmentId)}`));
    },

    // PUT /items/{item_id} — price and/or stock edit of an
    // existing listing. Mock-verified only: on the real API this
    // edits a LIVE listing (there is no sandbox), so live use is
    // an owner-authorized action, not a test path.
    async updateItem(itemId, { priceMinor = null, availableQuantity = null } = {}) {
      if (!itemId) throw mlError("mercadolibre_invalid_request", "updateItem needs an itemId");
      if (priceMinor === null && availableQuantity === null) {
        throw mlError("mercadolibre_invalid_request", "updateItem needs priceMinor and/or availableQuantity");
      }
      const body = {};
      if (priceMinor !== null) body.price = Number(mlMinorToDecimal(priceMinor));
      if (availableQuantity !== null) {
        if (!Number.isInteger(availableQuantity) || availableQuantity < 0) {
          throw mlError("mercadolibre_invalid_amount", `availableQuantity must be a non-negative integer, got ${String(availableQuantity)}`);
        }
        body.available_quantity = availableQuantity;
      }
      return normalizeItem(await request(`/items/${encodeURIComponent(itemId)}`, { method: "PUT", body }));
    },

    // Named refusals — surfaces that exist but were not verified
    // to an endpoint shape from the official docs in this pass.
    // Never fabricated data.
    async getAdsCampaigns() {
      throw mlError(
        "mercadolibre_ads_unsupported",
        "Mercado Ads campaign endpoints were not verified to an endpoint shape from the official docs in this pass, and they need an advertising scope + an active ads account",
      );
    },
    async getSettlement() {
      throw mlError(
        "mercadolibre_settlement_unsupported",
        "Seller payouts run through Mercado Pago, a separate API with its own app — no settlement endpoint exists in the Mercado Libre marketplace client",
      );
    },
    async getReturns() {
      throw mlError(
        "mercadolibre_returns_unsupported",
        "The claims/mediations + returns surface was not verified to an endpoint shape from the official docs in this pass",
      );
    },
    async createItem() {
      throw mlError(
        "mercadolibre_create_item_unsupported",
        "POST /items publishes a LIVE listing on the production API (Mercado Libre has no sandbox) — creating one is an owner-authorized live action, not a mocked-client method",
      );
    },
  };
}
