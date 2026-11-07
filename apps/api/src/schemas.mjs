// @botsteam-commerce/api — wire schemas (single source of truth).
//
// The router validates requests against these; the SDK parses
// responses with them. The OpenAPI document (openapi.json) mirrors
// them by hand — the contract test pins router <-> OpenAPI agreement.
// Money is always integer minor units; no floats cross the wire.
import { z } from "zod";

const uuid = z.string().uuid();
const currency = z.string().length(3);
const isoDate = z.string().datetime({ offset: true });

// ---- requests ----
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const createCartBodySchema = z.object({
  store_id: uuid,
  currency,
  customer_id: uuid.optional(),
});

export const addItemBodySchema = z.object({
  variant_id: uuid,
  quantity: z.number().int().min(1).max(999),
});

export const evaluateBodySchema = z.object({
  action: z.string().min(1).max(300),
  context: z.record(z.string(), z.unknown()).default({}),
});

export const reserveBodySchema = z.object({
  reference_type: z.string().min(1).max(200),
  reference_id: uuid,
  amount_minor: z.number().int().positive(),
  expires_at: isoDate,
});

export const engageBodySchema = z.object({
  scope: z.string().min(1).max(300),
  reason: z.string().min(1).max(1000),
});

// ---- responses ----
export const errorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export const healthResponseSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  db: z.enum(["ok", "down"]),
});

export const variantSchema = z.object({
  id: uuid,
  sku: z.string(),
  price_minor: z.number().int(),
  currency,
});

export const productSchema = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  status: z.string(),
  variants: z.array(variantSchema),
});

export const productsResponseSchema = z.object({
  products: z.array(productSchema),
  limit: z.number().int(),
  offset: z.number().int(),
});

export const cartItemSchema = z.object({
  id: uuid,
  variant_id: uuid,
  sku: z.string(),
  quantity: z.number().int(),
  unit_price_minor: z.number().int(),
  currency,
});

export const cartSchema = z.object({
  cart_id: uuid,
  store_id: uuid,
  customer_id: uuid.nullable(),
  currency,
  status: z.string(),
  expires_at: isoDate,
});

export const cartResponseSchema = z.object({
  cart: cartSchema,
  items: z.array(cartItemSchema),
});

export const checkoutResponseSchema = z.object({
  checkout_id: uuid,
  cart_id: uuid,
  total_minor: z.number().int(),
  currency,
  status: z.string(),
  expires_at: isoDate,
});

export const orderLineSchema = z.object({
  id: uuid,
  variant_id: uuid,
  quantity: z.number().int(),
  unit_price_minor: z.number().int(),
  line_total_minor: z.number().int(),
  currency,
});

export const orderSchema = z.object({
  order_id: uuid,
  store_id: uuid,
  checkout_id: uuid,
  order_number: z.string(),
  status: z.string(),
  total_minor: z.number().int(),
  currency,
  customer_id: uuid.nullable(),
});

export const orderResponseSchema = z.object({
  order: orderSchema,
  lines: z.array(orderLineSchema),
});

export const customerSchema = z.object({
  id: uuid,
  org_id: uuid,
  email: z.string(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  status: z.string(),
});

export const policyEvaluateResponseSchema = z.object({
  decision: z.enum(["allow", "deny", "require_approval"]),
  policy_id: uuid.nullable(),
  reason: z.string(),
});

export const reserveResponseSchema = z.object({
  reservation_id: uuid,
  budget_id: uuid,
  available_minor: z.number().int(),
});

export const killSwitchResponseSchema = z.object({
  switch_id: uuid,
  scope: z.string(),
  reason: z.string(),
});

export const releaseResponseSchema = z.object({ released: z.literal(true) });
