// @botsteam-commerce/supplier — Spocket adapter (Platform REST API).
//
// RESEARCH STATUS — READ THIS FIRST. Spocket's official developer
// docs live at developers.spocket.co (cited by every third-party
// guide below). On 2026-11-10 the docs site could NOT be fetched
// directly (the fetch failed with no HTTP status), so NO endpoint
// path, field name or response shape in this file is verified
// against the official docs first-hand. Everything below comes
// from third-party integration guides (RapidDev, Apr–Jul 2026)
// and is therefore THIRD-PARTY-ATTRIBUTED and UNVERIFIED. The
// adapter is CONTRACT_ONLY until a live account confirms the wire
// format: it maps the framework's thirteen methods onto the REST
// shapes those guides describe, parses responses defensively
// (several envelope/field spellings are accepted), and REFUSES
// every money-moving call. Nothing here is presented as verified.
//
// SOURCES (all third-party; official docs unreadable on 2026-11-10):
//   - Lovable Spocket guide, Mar 2026 (rapidevelopers.com):
//     base URL "https://app.spocket.co/api/v1", Bearer token auth,
//     OAuth2 partner flow (client ID/secret) as an alternative,
//     products endpoint returns supplier price (cost), suggested
//     retail price, processing time, inventory; pagination via
//     total_count + page/limit; API access needs a paid plan.
//   - Bolt.new Spocket guide, Apr 2026: API designed primarily
//     for the official Shopify/WooCommerce integrations; standalone
//     developer access depends on subscription tier; "Empire plan
//     and higher include developer API access"; endpoints cover
//     product browsing, product import, inventory, orders (create,
//     status, tracking), suppliers; auth is an API key sent as a
//     Bearer token; "some API documentation shows an access_token
//     flow — check the current developer documentation".
//   - Retool Spocket guide, Apr 2026: base URL "https://api.spocket.co"
//     with a note to verify the version path ("/v1 or /api");
//     endpoints /products, /orders, /suppliers; "API access is
//     typically available on paid plans (Pro and Empire tiers)".
//   - FlutterFlow Spocket guide, Jul 2026: base URL
//     "https://api.spocket.co/v1"; "Spocket's current rate limits
//     are not publicly documented"; "order creation in Spocket
//     flows through Shopify or WooCommerce stores rather than a
//     standalone REST endpoint" (i.e. standalone order creation is
//     contested — see createOrder below).
//
// CONFLICTS RECORDED, NEVER RESOLVED BY GUESSING:
//   - Base URL: app.spocket.co/api/v1 vs api.spocket.co/v1 vs
//     api.spocket.co. Default here is app.spocket.co/api/v1 (the
//     only source that states it flatly as "the Spocket API base
//     URL"); `baseUrl` is overridable. The correct host is
//     UNVERIFIED and must be confirmed against developers.spocket.co
//     or a live account before any live call.
//   - Plan tier for API access: Starter+ (Lovable) vs Pro+ (Retool)
//     vs Empire+ (Bolt). UNVERIFIED — the live gate is "the owner's
//     paid Spocket plan + API access", Harshal's decision.
//   - Auth: Bearer API key (all guides) vs OAuth2 client
//     credentials (Lovable/Bolt, "partner API"). This adapter
//     takes a Bearer token (apiKey or accessToken). The OAuth2
//     flow is NOT implemented — its token endpoint is unverified.
//
// NO SANDBOX (verified by absence across all four guides): no
// source documents a sandbox host, a test mode, or test
// credentials for Spocket. One guide says "use test or sandbox
// credentials if Spocket provides them. If not, use a real
// low-cost product ... and cancel immediately" — i.e. no sandbox
// is known. createOrder is therefore CONTRACT_ONLY: it throws
// supplier_spocket_order_unverified and NEVER places an order.
// The capability gate must refuse create_order until an owner
// verifies it live (verified_live); there is no verified_sandbox
// path for Spocket.
//
// NO MCP (verified 2026-11-10): the "Spocket MCP Server" listed
// on APIs.io and the spocket.dev site are a DIFFERENT product —
// an AI-agent hosting platform (spockethosting.com, "deploy from
// Claude Code"), not the Spocket dropshipping supplier. No
// supplier MCP exists for Spocket seller ops; this adapter talks
// directly to the REST API, exactly like CJ.
//
// WHAT HAS NO API (no endpoint documented in any source):
//   - Freight/shipping-rate quote: products carry a processing
//     time (days) and a supplier location, not a priced quote.
//     quoteFreight throws supplier_freight_unavailable.
//   - Balance/wallet: no endpoint documented.
//     getBalance throws supplier_balance_unsupported.
//   - Standalone payment: no pay endpoint documented (orders are
//     charged to the account's payment method at creation, per the
//     guides' flow). payOrder throws supplier_payment_unsupported.
//   - Cancel order: no endpoint documented (refunds/cancellations
//     go through Spocket's return process / dashboard).
//     cancelOrder throws supplier_cancel_unsupported.
//   - Disputes/returns: handled via supplier support tickets in
//     the Spocket dashboard, not an API. openDispute throws
//     supplier_dispute_unsupported.
//
// RATE LIMITS: not publicly documented (FlutterFlow guide). The
// client throttles to 1 req/s by default (throttleMs, injectable
// — tests pass 0), the same conservative default as the CJ free
// tier. Honour 429s: a 429 surfaces as supplier_spocket_error
// with the status; the caller backs off, the adapter never
// retries a money call on its own.
//
// CREDENTIALS: the adapter NEVER reads env or the vault. Callers
// pass credentials via options (vault refs are resolved by the
// caller). With neither apiKey nor accessToken the factory throws
// supplier_adapter_not_configured — never a fake adapter.
//
// MONEY: integer minor units only. Conversion uses DECIMAL-STRING
// parsing (never float math on money). A variant with no price is
// SKIPPED and recorded in adapter.skippedVariants — never priced
// 0, never guessed. Unknowns stay unknown (null + named reason).

import {
  supplierAvailabilitySchema,
  supplierProductSchema,
  supplierVariantSchema,
  supplierError,
} from "./index.mjs";

// Default base URL: app.spocket.co/api/v1 — the only source that
// states it flatly as "the Spocket API base URL" (Lovable guide,
// Mar 2026). CONFLICTS with api.spocket.co/v1 (FlutterFlow) and
// api.spocket.co (Retool). UNVERIFIED — override via baseUrl once
// a live account confirms the host.
export const SPOCKET_BASE_URL = "https://app.spocket.co/api/v1";

// Spocket USD decimals -> integer minor units, by decimal-string
// parsing only (never float math on money). Same algorithm as
// cjUsdToMinor / banggoodUsdToMinor: "12.34" -> 1234, "7.255" ->
// 726 (half-up on the third decimal), 6.2 -> 620. Returns null
// when the value carries no price at all.
export function spocketUsdToMinor(value) {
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

// Variant identity: Spocket needs product_id + variant_id together
// to price, stock and order a variant, so the providerVariantId
// carries both, pipe-separated. "-" stands for "no variant" (a
// product with no variants array — priced/stocked at product
// level).
export function spocketVariantId(productId, variantId) {
  return `${productId}|${variantId ?? "-"}`;
}

export function parseSpocketVariantId(providerVariantId) {
  const [productId, variantId] = String(providerVariantId ?? "").split("|");
  if (!productId) return null;
  return { productId, variantId: variantId && variantId !== "-" ? variantId : null };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createSpocketSupplierAdapter(options = {}) {
  const {
    apiKey = null,
    accessToken = null,
    baseUrl = SPOCKET_BASE_URL,
    fetchImpl = globalThis.fetch,
    throttleMs = 1000,
  } = options;

  if (!apiKey && !accessToken) {
    throw supplierError(
      "supplier_adapter_not_configured",
      "Spocket adapter needs an apiKey (Bearer token from the Spocket dashboard, Settings → API) or an accessToken passed via options — credentials are resolved by the caller, never read from env/vault by the adapter",
    );
  }
  if (typeof fetchImpl !== "function") {
    throw supplierError("supplier_adapter_not_configured", "Spocket adapter needs a fetch implementation");
  }

  const token = apiKey ?? accessToken;
  let lastRequestAt = 0;
  // contractOnly: no sandbox exists and no wire format is verified
  // against the official docs — every read is a best-effort mapping
  // of third-party-attributed shapes, and every money call refuses.
  const adapter = { providerCode: "spocket", sandboxOnly: false, contractOnly: true, skippedVariants: [] };

  async function throttle() {
    if (throttleMs <= 0) return;
    const now = Date.now();
    const wait = lastRequestAt + throttleMs - now;
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  }

  // One Spocket request. Auth is a Bearer token on every call.
  // 401/403 = the token is wrong or the plan has no API access;
  // any other non-2xx = supplier_spocket_error with the status.
  async function spRequest(method, path, { query = {}, body = null } = {}) {
    await throttle();
    const qs = new URLSearchParams(query).toString();
    const url = `${baseUrl}${path}${qs ? `?${qs}` : ""}`;
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: body === null ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw supplierError("supplier_spocket_unreachable", `Spocket request failed before a response: ${err.message}`);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const status = response.status;
    if (status === 401 || status === 403) {
      throw supplierError(
        "supplier_spocket_auth_error",
        `Spocket ${method} ${path} refused (HTTP ${status}): the API token is invalid, expired, or the plan has no API access — check the Spocket dashboard (Settings → API) and the plan tier`,
      );
    }
    if (status < 200 || status >= 300) {
      const message = payload?.message ?? payload?.error ?? `HTTP ${status}`;
      throw supplierError("supplier_spocket_error", `Spocket ${method} ${path} failed (HTTP ${status}): ${message}`);
    }
    return payload;
  }

  // The wire format is UNVERIFIED (see header): accept the
  // envelope spellings the guides imply — a bare array, or
  // { products: [...] } / { data: [...] } — and never invent a
  // total when the payload carries none.
  function parseList(payload) {
    if (Array.isArray(payload)) return { items: payload, total: payload.length };
    if (Array.isArray(payload?.products)) {
      return { items: payload.products, total: payload.total_count ?? payload.total ?? payload.products.length };
    }
    if (Array.isArray(payload?.data)) {
      return { items: payload.data, total: payload.total_count ?? payload.total ?? payload.data.length };
    }
    return { items: [], total: 0 };
  }

  function parseProduct(payload) {
    if (!payload) return null;
    return payload.product ?? payload.data ?? payload;
  }

  // Supplier location, from the fields the guides describe:
  // ship_from_us / ship_from_eu flags, or a supplier_country.
  // Absent all three, the origin is UNKNOWN — never guessed from
  // the product id or title.
  function shipsFromOf(product) {
    if (product?.supplier_country) return String(product.supplier_country);
    if (product?.ship_from_us) return "US";
    if (product?.ship_from_eu) return "EU";
    if (product?.supplier?.country) return String(product.supplier.country);
    return null;
  }

  function stockOf(record) {
    if (record === null || record === undefined) return null;
    for (const field of ["inventory", "stock", "quantity", "available_quantity"]) {
      const value = record[field];
      if (value === null || value === undefined || value === "") continue;
      const n = parseInt(String(value).trim(), 10);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return null;
  }

  function priceMinorOf(record) {
    if (record === null || record === undefined) return null;
    // Supplier cost first; a variant priced only at retail is not
    // a cost — it is not used as the supplier price.
    return spocketUsdToMinor(record.price ?? record.cost ?? record.supplier_price ?? null);
  }

  // One product -> its priced, stocked variants. A variant with no
  // price or no stock figure is SKIPPED and recorded — never
  // priced 0, never guessed.
  function variantsOf(product) {
    const productId = String(product?.id ?? product?.product_id ?? "");
    if (!productId) return [];
    const rawVariants = Array.isArray(product.variants) ? product.variants : [];
    const out = [];
    if (rawVariants.length === 0) {
      const vid = spocketVariantId(productId, null);
      const priceMinor = priceMinorOf(product);
      if (priceMinor === null || priceMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "spocket_variant_no_price" });
        return out;
      }
      const stock = stockOf(product);
      if (stock === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "spocket_variant_stock_unknown" });
        return out;
      }
      out.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: productId,
          sku: String(product.sku ?? productId),
          priceMinor,
          currency: "USD",
          stock,
        }),
      );
      return out;
    }
    for (const raw of rawVariants) {
      const variantId = String(raw.id ?? raw.variant_id ?? "");
      if (!variantId) continue;
      const vid = spocketVariantId(productId, variantId);
      const priceMinor = priceMinorOf(raw);
      if (priceMinor === null || priceMinor < 0) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "spocket_variant_no_price" });
        continue;
      }
      const stock = stockOf(raw);
      if (stock === null) {
        adapter.skippedVariants.push({ providerVariantId: vid, reason: "spocket_variant_stock_unknown" });
        continue;
      }
      out.push(
        supplierVariantSchema.parse({
          providerVariantId: vid,
          providerProductId: productId,
          sku: String(raw.sku ?? variantId),
          priceMinor,
          currency: "USD",
          stock,
        }),
      );
    }
    return out;
  }

  async function getProductRaw(providerProductId) {
    let payload;
    try {
      payload = await spRequest("GET", `/products/${encodeURIComponent(providerProductId)}`);
    } catch (err) {
      if (err.code === "supplier_spocket_error" && /HTTP 404/.test(err.message)) {
        throw supplierError("supplier_product_not_found", `no such Spocket product: ${providerProductId}`);
      }
      throw err;
    }
    const product = parseProduct(payload);
    if (!product || (!product.id && !product.product_id) || !product.title) {
      throw supplierError("supplier_product_not_found", `no such Spocket product: ${providerProductId}`);
    }
    return product;
  }

  // ---- catalog -------------------------------------------------

  adapter.health = async () => {
    const started = Date.now();
    await spRequest("GET", "/products", { query: { limit: "1", page: "1" } });
    return { ok: true, provider: "spocket", latencyMs: Date.now() - started };
  };

  adapter.searchProducts = async ({ query = "", categoryId = null, page = 1, size = 20 } = {}) => {
    const payload = await spRequest("GET", "/products", {
      query: {
        ...(query ? { search: query } : {}),
        ...(categoryId ? { category: String(categoryId) } : {}),
        page: String(page),
        limit: String(Math.min(100, Math.max(1, size))),
      },
    });
    const { items, total } = parseList(payload);
    const products = items.map((p) =>
      supplierProductSchema.parse({
        providerProductId: String(p.id ?? p.product_id),
        title: p.title ?? String(p.id ?? p.product_id),
        status: "active", // a listed Spocket product is on sale
      }),
    );
    return { products, total };
  };

  adapter.getProduct = async ({ providerProductId }) => {
    const product = await getProductRaw(providerProductId);
    return supplierProductSchema.parse({
      providerProductId: String(product.id ?? product.product_id),
      title: product.title,
      status: "active", // a product the API returns is on sale
    });
  };

  adapter.getVariants = async ({ providerProductId }) => {
    const product = await getProductRaw(providerProductId);
    adapter.skippedVariants = [];
    return variantsOf(product);
  };

  adapter.getAvailability = async ({ variants = [], destinationCountry } = {}) => {
    const results = [];
    for (const { providerVariantId } of variants) {
      const parsed = parseSpocketVariantId(providerVariantId);
      if (!parsed) {
        throw supplierError("supplier_spocket_error", `cannot parse Spocket variant id ${providerVariantId} (expected product|variant)`);
      }
      const product = await getProductRaw(parsed.productId);
      const all = variantsOf(product);
      const match = all.find((v) => v.providerVariantId === providerVariantId);
      if (!match) {
        throw supplierError(
          "supplier_spocket_error",
          `Spocket stock for variant ${providerVariantId} is unknown (no priced variant with a stock figure) — unknown, never guessed`,
        );
      }
      const shipsFrom = shipsFromOf(product);
      if (!shipsFrom) {
        throw supplierError(
          "supplier_spocket_error",
          `Spocket ships-from for variant ${providerVariantId} is unknown (no supplier country / ship_from flag on the product) — unknown, never guessed`,
        );
      }
      results.push(
        supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: match.stock > 0,
          stock: match.stock,
          shipsFrom,
        }),
      );
    }
    return results;
  };

  // NO freight endpoint is documented for Spocket: products carry
  // a processing time (days) and a supplier location, not a priced
  // shipping quote. Never invent a freight price.
  adapter.quoteFreight = async () => {
    throw supplierError(
      "supplier_freight_unavailable",
      "Spocket documents no freight/shipping-rate endpoint — products carry a processing time and a supplier location, not a priced quote; freight is unknown, never guessed",
    );
  };

  // NO wallet/balance endpoint is documented for Spocket.
  adapter.getBalance = async () => {
    throw supplierError(
      "supplier_balance_unsupported",
      "Spocket documents no wallet/balance endpoint — balance is unknown, never faked",
    );
  };

  // NO SANDBOX EXISTS (see header) and the standalone order
  // endpoint shape is contested across the guides (one guide says
  // order creation "flows through Shopify or WooCommerce stores
  // rather than a standalone REST endpoint"). A live Spocket order
  // moves real money to a real supplier, so createOrder REFUSES
  // until an owner with a paid Spocket plan + API access verifies
  // the endpoint and the order flow live (verified_live). The
  // idempotency key is still validated first, so a caller that
  // retries without one gets the idempotency error, not the gate.
  adapter.createOrder = async ({ idempotencyKey } = {}) => {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
      throw supplierError("supplier_idempotency_required", "createOrder needs an idempotencyKey");
    }
    throw supplierError(
      "supplier_spocket_order_unverified",
      "Spocket publishes no sandbox/test mode and the standalone order endpoint is unverified — createOrder is CONTRACT_ONLY until an owner with a paid Spocket plan + API access verifies a live order (verified_live); no order is placed, no money moves",
    );
  };

  // NO standalone payment endpoint is documented: Spocket orders
  // are charged to the account's payment method at creation.
  adapter.payOrder = async () => {
    throw supplierError(
      "supplier_payment_unsupported",
      "Spocket documents no standalone payment endpoint — orders are charged to the account's payment method at creation; payOrder is unsupported, never faked",
    );
  };

  async function getOrderRaw(providerOrderId) {
    let payload;
    try {
      payload = await spRequest("GET", `/orders/${encodeURIComponent(providerOrderId)}`);
    } catch (err) {
      if (err.code === "supplier_spocket_error" && /HTTP 404/.test(err.message)) {
        throw supplierError("supplier_order_not_found", `no such Spocket order: ${providerOrderId}`);
      }
      throw err;
    }
    const order = payload?.order ?? payload?.data ?? payload;
    if (!order || (!order.id && !order.order_id)) {
      throw supplierError("supplier_order_not_found", `no such Spocket order: ${providerOrderId}`);
    }
    return order;
  }

  adapter.getOrderStatus = async ({ providerOrderId }) => {
    const order = await getOrderRaw(providerOrderId);
    return { providerOrderId, status: String(order.status ?? "unknown") };
  };

  adapter.getTracking = async ({ providerOrderId }) => {
    const order = await getOrderRaw(providerOrderId);
    const trackingNumber = order.tracking_number ?? order.trackingNumber ?? null;
    const carrier = order.carrier ?? order.shipping_carrier ?? null;
    return [{
      event: "tracking_update",
      at: order.updated_at ?? order.created_at ?? null,
      providerOrderId,
      trackingNumber,
      carrier,
      trackingUrl: null,
    }];
  };

  // No cancel-order endpoint is documented: refunds and
  // cancellations go through Spocket's return process / dashboard.
  adapter.cancelOrder = async () => {
    throw supplierError(
      "supplier_cancel_unsupported",
      "Spocket documents no cancel-order endpoint — refunds/cancellations go through Spocket's return process in the dashboard; cancel is unsupported, never faked",
    );
  };

  // No dispute/returns endpoint is documented: order issues go
  // through supplier support tickets in the Spocket dashboard.
  adapter.openDispute = async () => {
    throw supplierError(
      "supplier_dispute_unsupported",
      "Spocket documents no dispute/returns endpoint — order issues are raised as supplier support tickets in the Spocket dashboard; dispute is unsupported, never faked",
    );
  };

  return adapter;
}
