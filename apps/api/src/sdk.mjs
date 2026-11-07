// @botsteam-commerce/api — typed SDK (Zod-validated client).
//
// The SDK is the first consumer of the API: the tests call the
// server through it, so a broken contract fails here first.
// Every method parses its response with the wire schemas, so a
// server that returns the wrong shape is a loud error, not a
// silent wrong value.
//
// Tracing: every call sends an X-Trace-Id — the caller's when
// given, else a fresh one minted for the call. The server echoes
// it on the response and records one span per authenticated call.
import { newTraceId } from "@botsteam-commerce/commerce-core";
import {
  healthResponseSchema,
  productsResponseSchema,
  cartResponseSchema,
  cartItemSchema,
  checkoutResponseSchema,
  orderResponseSchema,
  customerSchema,
  policyEvaluateResponseSchema,
  reserveResponseSchema,
  killSwitchResponseSchema,
  releaseResponseSchema,
  storeListResponseSchema,
  storeDetailSchema,
  createStoreResponseSchema,
  domainSchema,
  redirectSchema,
  redirectListResponseSchema,
  revisionSchema,
  revisionDetailSchema,
  revisionListResponseSchema,
  storeFlagSchema,
  storeFlagListResponseSchema,
  shippingRuleSchema,
  shippingRuleListResponseSchema,
  taxRuleSchema,
  taxRuleListResponseSchema,
  pageSchema,
  collectionSchema,
  collectionDetailSchema,
  announcementListResponseSchema,
  announcementSchema,
  promotionListResponseSchema,
  promotionSchema,
  collectionListResponseSchema,
  collectionProductSchema,
  addCollectionProductResponseSchema,
  removeCollectionProductResponseSchema,
  errorBodySchema,
} from "./schemas.mjs";

export class ApiClientError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createClient(baseUrl, { fetchFn = globalThis.fetch } = {}) {
  async function call(method, path, { token, body, schema, traceId } = {}) {
    const headers = { "content-type": "application/json", "x-trace-id": traceId ?? newTraceId() };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchFn(`${baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ApiClientError(res.status, "invalid_response", "the server returned non-JSON");
    }
    if (!res.ok) {
      const parsed = errorBodySchema.safeParse(data);
      const err = parsed.success ? parsed.data.error : { code: "unknown_error", message: text };
      throw new ApiClientError(res.status, err.code, err.message);
    }
    return schema ? schema.parse(data) : data;
  }

  return {
    health: () => call("GET", "/health", { schema: healthResponseSchema }),
    listProducts: (token, storeId, { limit, offset, traceId } = {}) => {
      const q = new URLSearchParams();
      if (limit !== undefined) q.set("limit", String(limit));
      if (offset !== undefined) q.set("offset", String(offset));
      const suffix = q.size ? `?${q}` : "";
      return call("GET", `/v1/stores/${storeId}/products${suffix}`, { token, traceId, schema: productsResponseSchema });
    },
    createCart: (token, input, { traceId } = {}) => call("POST", "/v1/carts", { token, body: input, traceId, schema: cartResponseSchema }),
    getCart: (token, cartId, { traceId } = {}) => call("GET", `/v1/carts/${cartId}`, { token, traceId, schema: cartResponseSchema }),
    addItem: (token, cartId, input, { traceId } = {}) => call("POST", `/v1/carts/${cartId}/items`, { token, body: input, traceId, schema: cartItemSchema }),
    checkout: (token, cartId, { traceId } = {}) => call("POST", `/v1/carts/${cartId}/checkout`, { token, traceId, schema: checkoutResponseSchema }),
    getOrder: (token, orderId, { traceId } = {}) => call("GET", `/v1/orders/${orderId}`, { token, traceId, schema: orderResponseSchema }),
    me: (token, { traceId } = {}) => call("GET", "/v1/customers/me", { token, traceId, schema: customerSchema }),
    evaluatePolicy: (token, input, { traceId } = {}) => call("POST", "/v1/policies/evaluate", { token, body: input, traceId, schema: policyEvaluateResponseSchema }),
    reserveBudget: (token, budgetId, input, { traceId } = {}) => call("POST", `/v1/budgets/${budgetId}/reserve`, { token, body: input, traceId, schema: reserveResponseSchema }),
    engageKillSwitch: (token, input, { traceId } = {}) => call("POST", "/v1/kill-switches", { token, body: input, traceId, schema: killSwitchResponseSchema }),
    releaseKillSwitch: (token, switchId, { traceId } = {}) => call("POST", `/v1/kill-switches/${switchId}/release`, { token, traceId, schema: releaseResponseSchema }),
    listStores: (token, { traceId } = {}) => call("GET", "/v1/stores", { token, traceId, schema: storeListResponseSchema }),
    createStore: (token, input, { traceId } = {}) => call("POST", "/v1/stores", { token, body: input, traceId, schema: createStoreResponseSchema }),
    getStore: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}`, { token, traceId, schema: storeDetailSchema }),
    addDomain: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/domains`, { token, body: input, traceId, schema: domainSchema }),
    listRedirects: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/redirects`, { token, traceId, schema: redirectListResponseSchema }),
    createRedirect: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/redirects`, { token, body: input, traceId, schema: redirectSchema }),
    listRevisions: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/revisions`, { token, traceId, schema: revisionListResponseSchema }),
    createRevision: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/revisions`, { token, body: input, traceId, schema: revisionDetailSchema }),
    getRevision: (token, storeId, revisionId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/revisions/${revisionId}`, { token, traceId, schema: revisionDetailSchema }),
    publishRevision: (token, storeId, revisionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/revisions/${revisionId}/publish`, { token, traceId, schema: revisionDetailSchema }),
    rollbackRevision: (token, storeId, revisionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/revisions/${revisionId}/rollback`, { token, traceId, schema: revisionDetailSchema }),
    listFlags: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/flags`, { token, traceId, schema: storeFlagListResponseSchema }),
    setFlag: (token, storeId, flagKey, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/flags/${flagKey}`, { token, body: input, traceId, schema: storeFlagSchema }),
    createShippingRule: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/shipping-rules`, { token, body: input, traceId, schema: shippingRuleSchema }),
    listShippingRules: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/shipping-rules`, { token, traceId, schema: shippingRuleListResponseSchema }),
    deleteShippingRule: (token, storeId, country, { traceId } = {}) => call("DELETE", `/v1/stores/${storeId}/shipping-rules/${country}`, { token, traceId, schema: shippingRuleSchema }),
    createTaxRule: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/tax-rules`, { token, body: input, traceId, schema: taxRuleSchema }),
    listTaxRules: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/tax-rules`, { token, traceId, schema: taxRuleListResponseSchema }),
    deleteTaxRule: (token, storeId, country, { traceId } = {}) => call("DELETE", `/v1/stores/${storeId}/tax-rules/${country}`, { token, traceId, schema: taxRuleSchema }),
    publishPage: (token, storeId, pageId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/pages/${pageId}/publish`, { token, traceId, schema: pageSchema }),
    unpublishPage: (token, storeId, pageId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/pages/${pageId}/unpublish`, { token, traceId, schema: pageSchema }),
    listCollections: (token, storeId, { kind, traceId } = {}) => call("GET", `/v1/stores/${storeId}/collections${kind ? `?kind=${kind}` : ""}`, { token, traceId, schema: collectionListResponseSchema }),
    createCollection: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/collections`, { token, body: input, traceId, schema: collectionSchema }),
    getCollection: (token, storeId, collectionId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/collections/${collectionId}`, { token, traceId, schema: collectionDetailSchema }),
    addCollectionProduct: (token, storeId, collectionId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/collections/${collectionId}/products`, { token, body: input, traceId, schema: addCollectionProductResponseSchema }),
    removeCollectionProduct: (token, storeId, collectionId, productId, { traceId } = {}) => call("DELETE", `/v1/stores/${storeId}/collections/${collectionId}/products/${productId}`, { token, traceId, schema: removeCollectionProductResponseSchema }),
    publishCollection: (token, storeId, collectionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/collections/${collectionId}/publish`, { token, traceId, schema: collectionSchema }),
    listAnnouncements: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/announcements`, { token, traceId, schema: announcementListResponseSchema }),
    createAnnouncement: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/announcements`, { token, body: input, traceId, schema: announcementSchema }),
    publishAnnouncement: (token, storeId, announcementId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/announcements/${announcementId}/publish`, { token, traceId, schema: announcementSchema }),
    unpublishAnnouncement: (token, storeId, announcementId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/announcements/${announcementId}/unpublish`, { token, traceId, schema: announcementSchema }),
    listPromotions: (token, storeId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/promotions`, { token, traceId, schema: promotionListResponseSchema }),
    createPromotion: (token, storeId, input, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/promotions`, { token, body: input, traceId, schema: promotionSchema }),
    getPromotion: (token, storeId, promotionId, { traceId } = {}) => call("GET", `/v1/stores/${storeId}/promotions/${promotionId}`, { token, traceId, schema: promotionSchema }),
    activatePromotion: (token, storeId, promotionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/promotions/${promotionId}/activate`, { token, traceId, schema: promotionSchema }),
    pausePromotion: (token, storeId, promotionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/promotions/${promotionId}/pause`, { token, traceId, schema: promotionSchema }),
    archivePromotion: (token, storeId, promotionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/promotions/${promotionId}/archive`, { token, traceId, schema: promotionSchema }),
    unpublishCollection: (token, storeId, collectionId, { traceId } = {}) => call("POST", `/v1/stores/${storeId}/collections/${collectionId}/unpublish`, { token, traceId, schema: collectionSchema }),
  };
}
