// @botsteam-commerce/api — typed SDK (Zod-validated client).
//
// The SDK is the first consumer of the API: the tests call the
// server through it, so a broken contract fails here first.
// Every method parses its response with the wire schemas, so a
// server that returns the wrong shape is a loud error, not a
// silent wrong value.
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
  async function call(method, path, { token, body, schema } = {}) {
    const headers = { "content-type": "application/json" };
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
    listProducts: (token, storeId, { limit, offset } = {}) => {
      const q = new URLSearchParams();
      if (limit !== undefined) q.set("limit", String(limit));
      if (offset !== undefined) q.set("offset", String(offset));
      const suffix = q.size ? `?${q}` : "";
      return call("GET", `/v1/stores/${storeId}/products${suffix}`, { token, schema: productsResponseSchema });
    },
    createCart: (token, input) => call("POST", "/v1/carts", { token, body: input, schema: cartResponseSchema }),
    getCart: (token, cartId) => call("GET", `/v1/carts/${cartId}`, { token, schema: cartResponseSchema }),
    addItem: (token, cartId, input) => call("POST", `/v1/carts/${cartId}/items`, { token, body: input, schema: cartItemSchema }),
    checkout: (token, cartId) => call("POST", `/v1/carts/${cartId}/checkout`, { token, schema: checkoutResponseSchema }),
    getOrder: (token, orderId) => call("GET", `/v1/orders/${orderId}`, { token, schema: orderResponseSchema }),
    me: (token) => call("GET", "/v1/customers/me", { token, schema: customerSchema }),
    evaluatePolicy: (token, input) => call("POST", "/v1/policies/evaluate", { token, body: input, schema: policyEvaluateResponseSchema }),
    reserveBudget: (token, budgetId, input) => call("POST", `/v1/budgets/${budgetId}/reserve`, { token, body: input, schema: reserveResponseSchema }),
    engageKillSwitch: (token, input) => call("POST", "/v1/kill-switches", { token, body: input, schema: killSwitchResponseSchema }),
    releaseKillSwitch: (token, switchId) => call("POST", `/v1/kill-switches/${switchId}/release`, { token, schema: releaseResponseSchema }),
  };
}
