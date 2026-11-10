// @botsteam-commerce/supplier — supplier adapter framework + capability
// matrix (master plan §7.2/7.3/38).
//
// A supplier adapter is NOT a supplier: it is the boundary to CJ /
// Doba / Printful / Printify / BigBuy / HyperSKU / EPROLO / Zendrop /
// a custom URL / the test supplier. Every adapter implements the
// same thirteen methods (§7.2); `assertAdapterShape` + the
// conformance suite in conformance.mjs pin the contract, so a real
// adapter can replace the test one without the callers changing.
//
// THE CAPABILITY GATE (the whole point of this package):
//   - Every method has a capability. NO method may be invoked
//     unless its capability is verified_sandbox or verified_live
//     for the specific account, country, currency and permission
//     (§7.2 rule, §38.2). A provider may support only a subset —
//     partial support is the normal case, never a failure to hide.
//   - The gate lives in `createGatedAdapter`: it wraps an adapter
//     and refuses every call whose capability is not verified.
//     Callers MUST go through a gated adapter; the raw adapter's
//     methods are for the conformance suite only.
//   - `createSupplierAdapter` builds an adapter by provider code.
//     "test", "cj", "banggood", "aliexpress", "printify", "spocket", "doba", "wholesale2b", "buy2bee" and "topdawg" exist today — the other named providers are
//     KNOWN (their codes are accepted) but have no adapter yet:
//     building one needs a supplier account, which is
//     BLOCKED_EXTERNAL. Asking for one throws
//     `supplier_adapter_not_built`, never a fake adapter. The CJ
//     adapter builds only with credentials passed via options
//     (apiKey or accessToken, resolved by the caller); without
//     them it throws `supplier_adapter_not_configured`, fail-closed.
//     The Banggood adapter builds only with (appId + appSecret) or
//     an accessToken passed via options; its createOrder goes to
//     Banggood's apibeta test host only (sandboxOnly).
//     The AliExpress adapter builds only with appKey + appSecret +
//     (accessToken or refreshToken) passed via options; every call
//     is HMAC-signed. It has NO sandbox (AliExpress publishes
//     none), so its createOrder is CONTRACT_ONLY and always refuses
//     with `supplier_order_sandbox_unavailable` (contractOnlyOrder).
//     The Printify adapter builds only with an accessToken
//     (Personal Access Token) + shopId passed via options; it has
//     NO sandbox (sandboxOnly: false) — a live createOrder is a
//     REAL, PAID order, so its create_order capability must stay
//     CONTRACT_ONLY / unverified until the owner explicitly
//     authorises a live order with a budget.
//     The Spocket adapter builds only with an apiKey/accessToken
//     passed via options; it is CONTRACT_ONLY (no sandbox exists,
//     wire format third-party-attributed and unverified) and its
//     createOrder always refuses until an owner verifies a live
//     order.
//     The Doba adapter builds only with (apiKey + apiSecret) or an
//     accessToken passed via options, PLUS a baseUrl (Doba
//     publishes no public base URL — it must be confirmed from
//     the account's API docs, never guessed); every Doba path is
//     an assumed REST v2.0 shape (pathsUnverified, contractOnly)
//     until a live account verifies it, and Doba has no documented
//     sandbox, so sandboxOnly is false.
//     The Wholesale2B adapter builds only with an apiKey passed via
//     options; its wire contract is UNVERIFIED (Wholesale2B
//     publishes no public endpoint reference — see
//     wholesale2b-provider.mjs) and its createOrder is
//     CONTRACT_ONLY: no sandbox exists, so the gate refuses it
//     until verified.
//     The Buy2Bee adapter builds only with an apiKey passed via
//     options; its createOrder goes to an explicitly supplied
//     sandbox host only (sandboxBaseUrl) and refuses without one
//     (CONTRACT_ONLY) — Buy2Bee publishes no public API docs, so
//     every endpoint path in that adapter is provisional (see its
//     header) and no live order path exists in it.
//     The TopDawg adapter builds only with an apiToken passed via
//     options; TopDawg publishes no public endpoint docs, so it
//     ships with NO endpoint map, NO base URL and NO auth scheme —
//     every data-plane method refuses with
//     `supplier_topdawg_api_undocumented` until the caller
//     supplies a verified endpoint map from the Premier-member
//     API docs. Its createOrder is CONTRACT_ONLY: no TopDawg
//     sandbox is published.
//   - An adapter may be read-only and still drive sourcing; it
//     must never be labelled full_auto_fulfillment.
//   - A timeout after a money action is UNKNOWN_EFFECT, not
//     FAILED (§38.2): the createOrder result carries `effect`
//     ("created" | "unknown"); an unknown effect must be
//     reconciled via getOrderStatus before any retry — the gated
//     wrapper never retries a money call on its own.

import { z } from "zod";

export const SUPPLIER_METHODS = [
  "health",
  "searchProducts",
  "getProduct",
  "getVariants",
  "getAvailability",
  "quoteFreight",
  "getBalance",
  "createOrder",
  "payOrder",
  "getOrderStatus",
  "getTracking",
  "cancelOrder",
  "openDispute",
];

// One capability per method. The capability matrix in the DB
// (supplier_capabilities, migration 0036) stores one row per
// (org, supplier, capability); a missing row means unverified.
export const SUPPLIER_CAPABILITIES = [
  "health", "search", "product", "variants", "availability", "freight_quote",
  "balance", "create_order", "pay_order", "order_status", "tracking",
  "cancel_order", "open_dispute",
];

export const METHOD_CAPABILITY = {
  health: "health",
  searchProducts: "search",
  getProduct: "product",
  getVariants: "variants",
  getAvailability: "availability",
  quoteFreight: "freight_quote",
  getBalance: "balance",
  createOrder: "create_order",
  payOrder: "pay_order",
  getOrderStatus: "order_status",
  getTracking: "tracking",
  cancelOrder: "cancel_order",
  openDispute: "open_dispute",
};

export const VERIFIED_CAPABILITY_STATUSES = ["verified_sandbox", "verified_live"];

// Provider codes the system knows. "test", "cj", "banggood", "aliexpress", "printify", "spocket", "doba", "wholesale2b", "buy2bee" and
// "topdawg" have adapters; the rest are accepted as codes and refused as
// adapters until a real one is built (supplier account required).
export const KNOWN_PROVIDERS = [
  "test", "cj", "banggood", "wholesale2b", "buy2bee", "topdawg", "aliexpress", "spocket", "doba", "printful", "printify", "bigbuy",
  "hypersku", "eprolo", "zendrop", "custom_url",
];

export const supplierMoneySchema = z.object({
  amountMinor: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

export const supplierProductSchema = z.object({
  providerProductId: z.string().min(1).max(300),
  title: z.string().min(1).max(500),
  status: z.enum(["active", "inactive"]),
});

export const supplierVariantSchema = z.object({
  providerVariantId: z.string().min(1).max(300),
  providerProductId: z.string().min(1).max(300),
  sku: z.string().min(1).max(300),
  priceMinor: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  stock: z.number().int().min(0),
});

export const supplierAvailabilitySchema = z.object({
  providerVariantId: z.string().min(1).max(300),
  inStock: z.boolean(),
  stock: z.number().int().min(0),
  shipsFrom: z.string().min(1).max(100),
});

export const supplierFreightQuoteSchema = z.object({
  service: z.string().min(1).max(100),
  costMinor: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  days: z.number().int().min(1),
});

export const supplierOrderResultSchema = z.object({
  providerOrderId: z.string().min(1).max(300),
  externalNumber: z.string().min(1).max(300),
  effect: z.enum(["created", "unknown"]),
  status: z.string().min(1).max(100),
});

export function supplierError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function assertAdapterShape(adapter) {
  if (typeof adapter !== "object" || adapter === null) {
    throw supplierError("invalid_supplier_adapter", "a supplier adapter must be an object");
  }
  if (typeof adapter.providerCode !== "string" || adapter.providerCode.length === 0) {
    throw supplierError("invalid_supplier_adapter", "a supplier adapter needs a providerCode");
  }
  for (const method of SUPPLIER_METHODS) {
    if (typeof adapter[method] !== "function") {
      throw supplierError("invalid_supplier_adapter", `supplier adapter ${adapter.providerCode} is missing ${method}`);
    }
  }
  return adapter;
}

// Wrap an adapter so every method first passes the capability
// gate. `checkCapability(capability, scope)` is supplied by the
// caller (commerce-core reads the matrix from the DB); it throws
// `capability_not_verified` when the capability is not verified
// for the requested scope. `scope` is { country, currency } and is
// passed through to the check. Money methods (createOrder,
// payOrder) are never retried by the wrapper — an unknown effect
// is returned as-is for reconciliation.
export function createGatedAdapter(adapter, checkCapability) {
  assertAdapterShape(adapter);
  if (typeof checkCapability !== "function") {
    throw supplierError("invalid_capability_gate", "a gated adapter needs a checkCapability function");
  }
  const gated = { providerCode: adapter.providerCode };
  for (const method of SUPPLIER_METHODS) {
    gated[method] = async (input = {}) => {
      const scope = { country: input?.country ?? input?.destinationCountry ?? null, currency: input?.currency ?? null };
      await checkCapability(METHOD_CAPABILITY[method], scope);
      return adapter[method](input);
    };
  }
  return gated;
}

export async function createSupplierAdapter(providerCode, options = {}) {
  if (providerCode === "test") {
    const { createTestSupplierAdapter } = await import("./test-provider.mjs");
    return createTestSupplierAdapter(options);
  }
  if (providerCode === "cj") {
    const { createCjSupplierAdapter } = await import("./cj-provider.mjs");
    return createCjSupplierAdapter(options);
  }
  if (providerCode === "banggood") {
    const { createBanggoodSupplierAdapter } = await import("./banggood-provider.mjs");
    return createBanggoodSupplierAdapter(options);
  }
  if (providerCode === "aliexpress") {
    const { createAliExpressSupplierAdapter } = await import("./aliexpress-provider.mjs");
    return createAliExpressSupplierAdapter(options);
  }
  if (providerCode === "printify") {
    const { createPrintifySupplierAdapter } = await import("./printify-provider.mjs");
    return createPrintifySupplierAdapter(options);
  }
  if (providerCode === "spocket") {
    const { createSpocketSupplierAdapter } = await import("./spocket-provider.mjs");
    return createSpocketSupplierAdapter(options);
  }
  if (providerCode === "doba") {
    const { createDobaSupplierAdapter } = await import("./doba-provider.mjs");
    return createDobaSupplierAdapter(options);
  }
  if (providerCode === "wholesale2b") {
    const { createWholesale2bSupplierAdapter } = await import("./wholesale2b-provider.mjs");
    return createWholesale2bSupplierAdapter(options);
  }
  if (providerCode === "buy2bee") {
    const { createBuy2beeSupplierAdapter } = await import("./buy2bee-provider.mjs");
    return createBuy2beeSupplierAdapter(options);
  }
  if (providerCode === "topdawg") {
    const { createTopdawgSupplierAdapter } = await import("./topdawg-provider.mjs");
    return createTopdawgSupplierAdapter(options);
  }
  if (KNOWN_PROVIDERS.includes(providerCode)) {
    throw supplierError(
      "supplier_adapter_not_built",
      `no adapter exists for ${providerCode} yet — building one needs a supplier account (BLOCKED_EXTERNAL)`,
    );
  }
  throw supplierError("unknown_supplier_provider", `unknown supplier provider code: ${providerCode}`);
}
