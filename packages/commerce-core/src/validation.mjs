// @botsteam-commerce/commerce-core — Zod validation for P1-01 inserts.
// Every write to the org/store tables goes through these schemas first;
// the database CHECKs/UNIQUEs are the second fence, never the first.

import { z } from "zod";

export const slugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "slug must be lowercase letters, digits and hyphens");

export const currencySchema = z.string().regex(/^[A-Z]{3}$/, "currency must be an ISO 4217 code (e.g. USD)");

export const countrySchema = z.string().regex(/^[A-Z]{2}$/, "country must be an ISO 3166-1 alpha-2 code (e.g. US)");

export const hostnameSchema = z
  .string()
  .regex(
    /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/,
    "hostname must be a valid lowercase domain",
  );

const uuidSchema = z.string().uuid();

export const organizationInsertSchema = z.object({
  id: uuidSchema.optional(),
  slug: slugSchema,
  name: z.string().min(1).max(200),
  status: z.enum(["active", "suspended", "archived"]).default("active"),
});

export const brandInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
});

export const storeInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  brandId: uuidSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
  defaultCurrency: currencySchema,
  defaultCountry: countrySchema.optional(),
  defaultLocale: z.string().min(2).max(20).default("en-US"),
  status: z.enum(["draft", "active", "paused", "archived"]).default("draft"),
});

export const domainInsertSchema = z.object({
  id: uuidSchema.optional(),
  storeId: uuidSchema,
  hostname: hostnameSchema,
  isPrimary: z.boolean().default(false),
});

export const merchantInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  legalName: z.string().min(1).max(300),
  country: countrySchema,
  taxId: z.string().min(1).max(100).optional(),
  kycStatus: z.enum(["pending", "verified", "rejected"]).default("pending"),
});

export const organizationMemberInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  userId: z.string().min(1).max(300),
  role: z.enum(["owner", "admin", "member", "viewer"]).default("member"),
});

// ---- P1-02: product / variant / supplier mapping ----

// Money is ALWAYS integer minor units (paise/cents) — never floats.
// A float price (10.5) is a validation error, not a rounding decision.
export const moneyMinorSchema = z.number().int().min(0);

export const supplierAdapterSchema = z.enum([
  "cj",
  "banggood",
  "aliexpress",
  "buy2bee",
  "wholesale2b",
  "spocket",
  "topdawg",
  "doba",
  "printful",
  "printify",
  "bigbuy",
  "hypersku",
  "eprolo",
  "zendrop",
  "custom_url",
]);

export const supplierInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  name: z.string().min(1).max(200),
  adapter: supplierAdapterSchema,
  status: z.enum(["active", "paused", "disabled"]).default("active"),
});

export const supplierProductInsertSchema = z.object({
  id: uuidSchema.optional(),
  supplierId: uuidSchema,
  supplierSku: z.string().min(1).max(200),
  title: z.string().min(1).max(500),
  status: z.enum(["active", "inactive"]).default("active"),
});

export const productInsertSchema = z.object({
  id: uuidSchema.optional(),
  storeId: uuidSchema,
  brandId: uuidSchema.optional(),
  slug: slugSchema,
  name: z.string().min(1).max(300),
  description: z.string().max(5000).optional(),
  status: z.enum(["draft", "active", "archived"]).default("draft"),
});

export const variantInsertSchema = z.object({
  id: uuidSchema.optional(),
  productId: uuidSchema,
  sku: z.string().min(1).max(200),
  title: z.string().max(300).optional(),
  priceMinor: moneyMinorSchema,
  currency: currencySchema,
  compareAtMinor: moneyMinorSchema.optional(),
  weightGrams: z.number().int().min(0).optional(),
  status: z.enum(["draft", "active", "archived"]).default("draft"),
});

export const productOptionInsertSchema = z.object({
  id: uuidSchema.optional(),
  productId: uuidSchema,
  name: z.string().min(1).max(100),
  position: z.number().int().min(0).default(0),
});

export const productOptionValueInsertSchema = z.object({
  id: uuidSchema.optional(),
  optionId: uuidSchema,
  value: z.string().min(1).max(200),
  position: z.number().int().min(0).default(0),
});

export const supplierOfferInsertSchema = z.object({
  id: uuidSchema.optional(),
  variantId: uuidSchema,
  supplierProductId: uuidSchema,
  costMinor: moneyMinorSchema,
  currency: currencySchema,
  leadTimeDays: z.number().int().min(0).optional(),
  moq: z.number().int().min(1).default(1),
  stockStatus: z.enum(["in_stock", "out_of_stock", "unknown"]).default("unknown"),
  isPrimary: z.boolean().default(false),
});

// ---- P1-03: cart / checkout / price quote ----

export const sessionTokenHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "session token hash must be a SHA-256 hex string");

export const cartInsertSchema = z.object({
  id: uuidSchema.optional(),
  storeId: uuidSchema,
  sessionTokenHash: sessionTokenHashSchema,
  customerId: uuidSchema.optional(),
  currency: currencySchema,
  status: z.enum(["active", "abandoned", "converted", "expired"]).default("active"),
  expiresAt: z.string().datetime({ offset: true }),
});

export const cartItemInsertSchema = z.object({
  id: uuidSchema.optional(),
  cartId: uuidSchema,
  variantId: uuidSchema,
  quantity: z.number().int().min(1),
  unitPriceMinor: moneyMinorSchema,
  currency: currencySchema,
});

export const priceQuoteInsertSchema = z
  .object({
    id: uuidSchema.optional(),
    variantId: uuidSchema,
    unitPriceMinor: moneyMinorSchema,
    currency: currencySchema,
    compareAtMinor: moneyMinorSchema.optional(),
    validFrom: z.string().datetime({ offset: true }).optional(),
    validUntil: z.string().datetime({ offset: true }),
    issuedBy: z.string().min(1).max(200).default("system"),
  })
  .refine((q) => !q.validFrom || new Date(q.validUntil) > new Date(q.validFrom), {
    message: "validUntil must be after validFrom",
  });

export const checkoutSessionInsertSchema = z.object({
  id: uuidSchema.optional(),
  cartId: uuidSchema,
  status: z.enum(["created", "pending_payment", "paid", "failed", "cancelled", "expired"]).default("created"),
  currency: currencySchema,
  expiresAt: z.string().datetime({ offset: true }),
  paymentIntentRef: z.string().min(1).max(300).optional(),
});

export const checkoutLineInsertSchema = z.object({
  id: uuidSchema.optional(),
  checkoutId: uuidSchema,
  variantId: uuidSchema,
  quoteId: uuidSchema,
  quantity: z.number().int().min(1),
  unitPriceMinor: moneyMinorSchema,
  currency: currencySchema,
});

// ---- P1-04: order / payment / supplier / refund state axes + events ----

export const orderStatusSchema = z.enum(["placed", "paid", "processing", "fulfilled", "delivered", "cancelled", "refunded", "partially_refunded"]);
export const paymentIntentStatusSchema = z.enum(["created", "requires_action", "processing", "authorized", "captured", "succeeded", "failed", "cancelled"]);
export const supplierPurchaseStatusSchema = z.enum(["draft", "placed", "confirmed", "shipped", "delivered", "cancelled", "failed"]);
export const fulfillmentStatusSchema = z.enum(["pending", "packed", "shipped", "delivered", "cancelled", "failed"]);
export const returnRequestStatusSchema = z.enum(["requested", "approved", "rejected", "received", "completed", "cancelled"]);
export const refundStatusSchema = z.enum(["pending", "succeeded", "failed", "cancelled"]);

export const merchantOrderInsertSchema = z.object({
  id: uuidSchema.optional(),
  storeId: uuidSchema,
  checkoutId: uuidSchema,
  orderNumber: z.string().min(1).max(100),
  status: orderStatusSchema.default("placed"),
  currency: currencySchema,
  customerId: uuidSchema.optional(),
});

export const merchantOrderLineInsertSchema = z.object({
  id: uuidSchema.optional(),
  orderId: uuidSchema,
  variantId: uuidSchema,
  quoteId: uuidSchema,
  quantity: z.number().int().min(1),
  unitPriceMinor: moneyMinorSchema,
  currency: currencySchema,
});

export const paymentIntentInsertSchema = z.object({
  id: uuidSchema.optional(),
  orderId: uuidSchema,
  provider: z.enum(["razorpay", "stripe", "test"]),
  providerIntentId: z.string().min(1).max(300).optional(),
  amountMinor: moneyMinorSchema,
  currency: currencySchema,
  status: paymentIntentStatusSchema.default("created"),
});

export const pspProviderSchema = z.enum(["razorpay", "stripe", "test"]);

// Buyer context for a PSP checkout session. The amount and currency are
// NEVER taken from the buyer — the adapter reads the order total from the DB.
export const buyerContextSchema = z.object({
  email: z.string().email().max(254),
  name: z.string().min(1).max(200).optional(),
});

// What createCheckoutSession returns. No redirect URL here: the test provider
// has no hosted page; P3-04 adds the provider redirect for real PSPs.
export const paymentSessionSchema = z.object({
  provider: pspProviderSchema,
  providerIntentId: z.string().min(1).max(300),
  orderId: uuidSchema,
  amountMinor: moneyMinorSchema,
  currency: currencySchema,
  status: paymentIntentStatusSchema,
});

// The authoritative payment state, as reported by the provider.
// capturedAmountMinor is the amount actually taken: the full amount when the
// intent is captured/succeeded, 0 while it is merely authorized.
export const paymentAuthoritativeStateSchema = z.object({
  provider: pspProviderSchema,
  providerIntentId: z.string().min(1).max(300),
  orderId: uuidSchema,
  status: paymentIntentStatusSchema,
  amountMinor: moneyMinorSchema,
  currency: currencySchema,
  capturedAmountMinor: moneyMinorSchema,
});

export const refundAuthoritativeStateSchema = z.object({
  provider: pspProviderSchema,
  providerRefundId: z.string().min(1).max(300),
  refundId: uuidSchema,
  paymentIntentId: uuidSchema,
  amountMinor: moneyMinorSchema,
  currency: currencySchema,
  status: z.enum(["pending", "succeeded", "failed", "cancelled"]),
});

// Settlement line shape (P3-08): one event the PSP reports. amount is
// signed — captures positive, refunds negative. 'fee' lines (PSP
// processing fees) have no record on our side, so they reconcile as
// 'unverified', never 'matched'.
export const settlementLineSchema = z.object({
  refType: z.enum(["capture", "refund", "chargeback_fee", "fee", "adjustment"]),
  ref: z.string().min(1).max(300),
  amountMinor: z.number().int(),
  feeMinor: moneyMinorSchema,
  taxMinor: moneyMinorSchema,
});

// Settlement batch shape (P3-08 builds the import; the test provider settles
// nothing and returns an empty list — that is a true report, not a stub).
export const settlementBatchSchema = z.object({
  provider: pspProviderSchema,
  batchId: z.string().min(1).max(300),
  rangeStart: z.string().datetime({ offset: true }),
  rangeEnd: z.string().datetime({ offset: true }),
  currency: currencySchema,
  capturedMinor: moneyMinorSchema,
  refundedMinor: moneyMinorSchema,
  feesMinor: moneyMinorSchema,
  payoutMinor: moneyMinorSchema,
  settlementCount: z.number().int().min(0),
  lines: z.array(settlementLineSchema).optional(),
});

export const verifiedCallbackSchema = z.object({
  verified: z.boolean(),
  eventId: z.string().min(1).max(300).nullable(),
  provider: pspProviderSchema,
});

// ---- Supplier adapter framework (Phase 3 remainder, master plan §7.2/7.3/38) ----
export const supplierCapabilitySchema = z.enum([
  "health", "search", "product", "variants", "availability", "freight_quote",
  "balance", "create_order", "pay_order", "order_status", "tracking",
  "cancel_order", "open_dispute",
]);
export const supplierCapabilityStatusSchema = z.enum([
  "unverified", "verified_sandbox", "verified_live", "unsupported", "failed",
]);
export const supplierCapabilityScopeSchema = z.object({
  countries: z.array(z.string().regex(/^[A-Z]{2}$/)).default([]),
  currencies: z.array(z.string().regex(/^[A-Z]{3}$/)).default([]),
});

// ---- P3-02: authoritative server-side pricing ----

export const shippingRuleInsertSchema = z.object({
  id: uuidSchema.optional(),
  storeId: uuidSchema,
  country: countrySchema,
  rateMinor: moneyMinorSchema,
  freeAboveMinor: moneyMinorSchema.optional().nullable(),
  currency: currencySchema,
});

export const taxRuleInsertSchema = z.object({
  id: uuidSchema.optional(),
  storeId: uuidSchema,
  country: countrySchema,
  name: z.string().min(1).max(100),
  rateBps: z.number().int().min(0).max(10000),
  inclusive: z.boolean().default(false),
});

export const priceCheckoutInputSchema = z.object({
  checkoutId: uuidSchema,
  country: countrySchema,
});

export const checkoutPriceQuoteSchema = z.object({
  id: uuidSchema,
  orgId: uuidSchema,
  checkoutId: uuidSchema,
  storeId: uuidSchema,
  currency: currencySchema,
  country: countrySchema,
  subtotalMinor: moneyMinorSchema,
  freightMinor: moneyMinorSchema,
  taxMinor: moneyMinorSchema,
  discountMinor: moneyMinorSchema,
  totalMinor: moneyMinorSchema,
  shippingRuleId: uuidSchema.nullable(),
  taxRuleId: uuidSchema.nullable(),
  expiresAt: z.string().datetime({ offset: true }),
  hash: z.string().length(64),
  createdAt: z.string().datetime({ offset: true }),
});

// ---- P3-03: PSP webhook events (the provider's format for the test
// provider; a real adapter's format arrives with P3-04). The schema is
// the allowlist: unknown fields are stripped before the payload is
// stored, so no buyer PII or provider-internal field ever lands in
// payment_events. amount + currency are always present — an event
// whose amount does not match its intent is recorded but not applied.
export const pspWebhookEventSchema = z.object({
  event_id: z.string().min(1).max(300),
  type: z.enum(["intent_created", "authorized", "captured", "failed", "cancelled", "refunded", "chargeback.opened", "chargeback.won", "chargeback.lost"]),
  provider_intent_id: z.string().min(1).max(300),
  amount_minor: moneyMinorSchema,
  currency: currencySchema,
  // Chargeback events only (P3-07): the provider's chargeback id, the
  // bank's fee, and the bank's reason. Absent for intent events.
  chargeback_id: z.string().min(1).max(300).optional(),
  fee_minor: moneyMinorSchema.optional(),
  reason: z.string().min(1).max(500).optional(),
});

export const webhookReceiptSchema = z.object({
  received: z.literal(true),
  applied: z.boolean(),
  duplicate: z.boolean(),
  reason: z.string().nullable(),
});

export const paymentEventInsertSchema = z.object({
  id: uuidSchema.optional(),
  paymentIntentId: uuidSchema,
  eventType: z.enum(["intent_created", "authorized", "captured", "failed", "cancelled", "refunded"]),
  providerEventId: z.string().min(1).max(300).optional(),
  amountMinor: moneyMinorSchema,
  currency: currencySchema,
  payload: z.record(z.string(), z.unknown()).optional(),
});

export const supplierPurchaseInsertSchema = z.object({
  id: uuidSchema.optional(),
  orderId: uuidSchema,
  supplierId: uuidSchema,
  supplierOrderRef: z.string().min(1).max(300).optional(),
  status: supplierPurchaseStatusSchema.default("draft"),
  costMinor: moneyMinorSchema,
  currency: currencySchema,
});

export const fulfillmentInsertSchema = z.object({
  id: uuidSchema.optional(),
  orderId: uuidSchema,
  supplierPurchaseId: uuidSchema,
  status: fulfillmentStatusSchema.default("pending"),
  trackingNumber: z.string().min(1).max(200).optional(),
  carrier: z.string().min(1).max(200).optional(),
  shippedAt: z.string().datetime({ offset: true }).optional(),
  deliveredAt: z.string().datetime({ offset: true }).optional(),
});

export const trackingEventInsertSchema = z.object({
  id: uuidSchema.optional(),
  fulfillmentId: uuidSchema,
  eventType: z.string().min(1).max(200),
  location: z.string().min(1).max(300).optional(),
  occurredAt: z.string().datetime({ offset: true }),
});

export const returnRequestInsertSchema = z.object({
  id: uuidSchema.optional(),
  orderId: uuidSchema,
  reason: z.string().min(1).max(1000),
  status: returnRequestStatusSchema.default("requested"),
  requestedBy: z.string().min(1).max(300).optional(),
});

export const refundInsertSchema = z.object({
  id: uuidSchema.optional(),
  orderId: uuidSchema,
  returnRequestId: uuidSchema.optional(),
  paymentIntentId: uuidSchema,
  amountMinor: z.number().int().min(1),
  currency: currencySchema,
  status: refundStatusSchema.default("pending"),
  providerRefundId: z.string().min(1).max(300).optional(),
});

// ---- P1-05: audit / inbox / outbox / event journal ----

export const auditEventInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  actorType: z.enum(["owner", "ai_ceo", "system", "customer", "provider"]),
  actorRef: z.string().min(1).max(300).optional(),
  entityType: z.string().min(1).max(200),
  entityId: uuidSchema.optional(),
  action: z.string().min(1).max(300),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const inboxMessageInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  provider: z.string().min(1).max(200),
  messageId: z.string().min(1).max(500),
  eventType: z.string().min(1).max(300),
  payload: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["received", "processing", "processed", "failed", "dead"]).default("received"),
});

export const outboxMessageInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  destination: z.string().min(1).max(300),
  eventType: z.string().min(1).max(300),
  payload: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().min(1).max(500),
  status: z.enum(["pending", "sending", "sent", "failed", "cancelled", "dead"]).default("pending"),
  nextAttemptAt: z.string().datetime({ offset: true }).optional(),
});

// ---- P1-06: balanced money ledger + FX ----

export const fxRateInsertSchema = z
  .object({
    id: uuidSchema.optional(),
    baseCurrency: currencySchema,
    quoteCurrency: currencySchema,
    rate: z.number().positive(),
    validFrom: z.string().datetime({ offset: true }).optional(),
    validUntil: z.string().datetime({ offset: true }),
    source: z.string().min(1).max(200),
  })
  .refine((r) => r.baseCurrency !== r.quoteCurrency, { message: "base and quote currencies must differ" })
  .refine((r) => !r.validFrom || new Date(r.validUntil) > new Date(r.validFrom), { message: "validUntil must be after validFrom" });

export const ledgerJournalInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  reportingCurrency: currencySchema,
  memo: z.string().min(1).max(1000).optional(),
});

export const ledgerAccountInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  code: z.string().min(1).max(100),
  name: z.string().min(1).max(300),
  accountType: z.enum(["asset", "liability", "equity", "revenue", "expense"]),
  currency: currencySchema,
  isSystem: z.boolean().default(false),
});

export const ledgerEntryInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  journalId: uuidSchema,
  accountId: uuidSchema,
  entryType: z.enum(["debit", "credit"]),
  amountMinor: z.number().int().positive(),
  currency: currencySchema,
  fxRate: z.number().positive().optional(),
  baseAmountMinor: z.number().int().positive().optional(),
  referenceType: z.string().min(1).max(200).optional(),
  referenceId: uuidSchema.optional(),
  memo: z.string().min(1).max(1000).optional(),
});

// ---- P1-07: owner roles + customer session boundaries ----

export const customerInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  email: z.string().email().max(320),
  name: z.string().min(1).max(300).optional(),
  phone: z.string().min(1).max(50).optional(),
  status: z.enum(["active", "blocked"]).default("active"),
});

export const customerAddressInsertSchema = z.object({
  id: uuidSchema.optional(),
  customerId: uuidSchema,
  label: z.string().min(1).max(100).optional(),
  line1: z.string().min(1).max(500),
  line2: z.string().min(1).max(500).optional(),
  city: z.string().min(1).max(200),
  state: z.string().min(1).max(200).optional(),
  postalCode: z.string().min(1).max(50).optional(),
  country: z.string().length(2),
  isDefault: z.boolean().default(false),
});

export const customerSessionInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  customerId: uuidSchema,
  storeId: uuidSchema,
  sessionTokenHash: sessionTokenHashSchema,
  expiresAt: z.string().datetime({ offset: true }),
});

export const ownerRoleInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(1000).optional(),
});

export const rolePermissionInsertSchema = z.object({
  id: uuidSchema.optional(),
  roleId: uuidSchema,
  permission: z.string().min(1).max(300),
});

export const roleAssignmentInsertSchema = z.object({
  id: uuidSchema.optional(),
  roleId: uuidSchema,
  memberId: uuidSchema,
});

// ---- P1-08: deterministic policy engine ----

const policyConditionSchema = z.lazy(() =>
  z.union([
    z.object({ field: z.string().min(1).max(200), op: z.enum(["=", "!=", "<", "<=", ">", ">=", "in", "not_in"]), value: z.union([z.number(), z.string(), z.array(z.union([z.number(), z.string()]))]) }),
    z.object({ and: z.array(policyConditionSchema).min(1) }),
    z.object({ or: z.array(policyConditionSchema).min(1) }),
    z.object({ not: policyConditionSchema }),
  ]),
);

export const policyInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  name: z.string().min(1).max(300),
  action: z.string().min(1).max(300),
  effect: z.enum(["allow", "deny", "require_approval"]),
  priority: z.number().int().min(0).default(100),
  conditions: policyConditionSchema.optional(),
  validFrom: z.string().datetime({ offset: true }).optional(),
  validUntil: z.string().datetime({ offset: true }).optional(),
  isActive: z.boolean().default(true),
  createdBy: uuidSchema.optional(),
});

export const policyDecisionInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  policyId: uuidSchema.optional(),
  action: z.string().min(1).max(300),
  context: z.record(z.string(), z.unknown()).default({}),
  decision: z.enum(["allow", "deny", "require_approval"]),
  reason: z.string().min(1).max(1000),
});

// ---- P1-09: budget reservation + kill switches ----

export const budgetInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  storeId: uuidSchema.optional(),
  scope: z.string().min(1).max(300),
  amountMinor: z.number().int().min(0),
  currency: currencySchema,
  period: z.enum(["daily", "weekly", "monthly", "all_time"]),
  isActive: z.boolean().default(true),
});

export const budgetReservationInsertSchema = z.object({
  id: uuidSchema.optional(),
  budgetId: uuidSchema,
  orgId: uuidSchema,
  referenceType: z.string().min(1).max(200),
  referenceId: uuidSchema,
  amountMinor: z.number().int().positive(),
  currency: currencySchema,
  status: z.enum(["held", "consumed", "released", "expired"]).default("held"),
  expiresAt: z.string().datetime({ offset: true }),
});

export const killSwitchInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  scope: z.string().min(1).max(300),
  reason: z.string().min(1).max(1000),
  engagedBy: uuidSchema.optional(),
});

// ---- P1-10: provider vault refs + error mapping ----

export const providerCredentialInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  supplierId: uuidSchema.optional(),
  provider: z.string().min(1).max(200),
  providerType: z.enum(["supplier", "psp", "ai", "media", "email", "sms", "ads"]),
  vaultRef: z.string().startsWith("vault://").max(500),
  label: z.string().min(1).max(300).optional(),
  environment: z.enum(["sandbox", "production"]),
  status: z.enum(["active", "revoked", "expired"]).default("active"),
  lastRotatedAt: z.string().datetime({ offset: true }).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  createdBy: uuidSchema.optional(),
});

export const providerErrorMapInsertSchema = z.object({
  id: uuidSchema.optional(),
  provider: z.string().min(1).max(200),
  providerCode: z.string().min(1).max(300),
  category: z.enum(["retryable", "rejected", "uncertain_write", "blocked"]),
  retryAfterSeconds: z.number().int().min(0).optional(),
  messageTemplate: z.string().min(1).max(1000),
  isActive: z.boolean().default(true),
});

// ---- P1-11: owner sessions (the API's owner auth) ----

export const ownerSessionInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  memberId: uuidSchema,
  sessionTokenHash: sessionTokenHashSchema,
  expiresAt: z.string().datetime({ offset: true }),
});

// ---- P2-02: theme tokens + page/block schema ----

const hexColorSchema = z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "a color must be a #rgb or #rrggbb hex value");

const themeColorsSchema = z.object({
  background: hexColorSchema,
  surface: hexColorSchema,
  text: hexColorSchema,
  muted: hexColorSchema,
  primary: hexColorSchema,
  accent: hexColorSchema,
});

const themeFontsSchema = z.object({
  body: z.string().min(1).max(200),
  heading: z.string().min(1).max(200),
});

const themeSpacingSchema = z.object({
  radius: z.enum(["0px", "4px", "8px", "12px", "16px"]).default("8px"),
  containerMaxWidth: z.number().int().min(480).max(1920).default(1200),
});

export const themeTokensSchema = z.object({
  colors: themeColorsSchema,
  fonts: themeFontsSchema,
  spacing: themeSpacingSchema.default({ radius: "8px", containerMaxWidth: 1200 }),
});

export const themeInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  storeId: uuidSchema,
  name: z.string().trim().min(1).max(200),
  tokens: themeTokensSchema,
  isActive: z.boolean().default(false),
});

const pageSlugSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "a slug is lowercase kebab-case");

export const collectionInsertSchema = z.object({
  storeId: uuidSchema,
  kind: z.enum(["collection", "category"]),
  slug: pageSlugSchema,
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  status: z.enum(["draft", "published", "archived"]).default("draft"),
  sortOrder: z.number().int().default(0),
});

export const postInsertSchema = z.object({
  storeId: uuidSchema,
  slug: pageSlugSchema,
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(100000),
});

export const reviewInsertSchema = z.object({
  storeId: uuidSchema,
  productId: uuidSchema,
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().min(1).max(200).nullable().optional(),
  body: z.string().trim().min(1).max(5000),
});

// Phase 6 AI Suite (workstream A): the provider registry is fail-closed —
// a job can only name a provider the registry knows. Today that is
// 'test' only; a real adapter (Azure OpenAI, Sarvam, image/video) joins
// the enum together with its vault:// credential ref, never before.
export const sizeChartMeasurementsSchema = z
  .record(z.string().min(1).max(50), z.number().finite().min(0))
  .refine((m) => Object.keys(m).length > 0, { message: "at least one measurement is required" });

export const sizeChartRowSchema = z.object({
  sizeLabel: z.string().trim().min(1).max(50),
  measurements: sizeChartMeasurementsSchema,
});

export const sizeChartInsertSchema = z.object({
  storeId: z.string().uuid(),
  categoryId: z.string().uuid().nullable().optional(),
  name: z.string().trim().min(1).max(100),
  source: z.enum(["manual", "ai_draft"]).default("manual"),
  aiDraft: z.string().max(4000).nullable().optional(),
  rows: z.array(sizeChartRowSchema).min(1).max(50),
});

const aPlusModuleSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("banner"),
    headline: z.string().trim().min(1).max(200),
    subheadline: z.string().trim().min(1).max(500).optional(),
  }),
  z.object({
    type: z.literal("comparison"),
    title: z.string().trim().min(1).max(100).optional(),
    rows: z
      .array(z.object({ label: z.string().trim().min(1).max(80), value: z.string().trim().min(1).max(200) }))
      .min(1)
      .max(20),
  }),
  z.object({
    type: z.literal("image_text"),
    heading: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(2000),
    imageUrl: z.string().url().max(2000).optional(),
  }),
  z.object({
    type: z.literal("brand_story"),
    heading: z.string().trim().min(1).max(200).optional(),
    story: z.string().trim().min(1).max(2000),
  }),
]);

export const aPlusBodySchema = z.object({
  modules: z.array(aPlusModuleSchema).min(1).max(20),
  aiNote: z.string().max(4000).optional(),
});

// The 22 scheduled languages IndicTrans2 covers, plus English as
// the storefront default. Codes are BCP-47 primary subtags (2-3
// lowercase letters): Bodo, Dogri, Konkani, Maithili, Manipuri and
// Santali have no 2-letter code, so the regex allows 2-3 letters.
export const SUPPORTED_LOCALES = [
  { code: "en", name: "English" },
  { code: "as", name: "Assamese" },
  { code: "bn", name: "Bengali" },
  { code: "brx", name: "Bodo" },
  { code: "doi", name: "Dogri" },
  { code: "gu", name: "Gujarati" },
  { code: "hi", name: "Hindi" },
  { code: "kn", name: "Kannada" },
  { code: "ks", name: "Kashmiri" },
  { code: "kok", name: "Konkani" },
  { code: "mai", name: "Maithili" },
  { code: "ml", name: "Malayalam" },
  { code: "mni", name: "Manipuri" },
  { code: "mr", name: "Marathi" },
  { code: "ne", name: "Nepali" },
  { code: "or", name: "Odia" },
  { code: "pa", name: "Punjabi" },
  { code: "sa", name: "Sanskrit" },
  { code: "sat", name: "Santali" },
  { code: "sd", name: "Sindhi" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "ur", name: "Urdu" },
];

export const localeCodeSchema = z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/);
export const translationSubjectSchema = z.enum(["product", "collection", "page", "post"]);
export const translationFieldSchema = z.enum(["name", "description", "title", "body"]);

export const storeLocaleInsertSchema = z.object({
  storeId: z.string().uuid(),
  locale: localeCodeSchema,
  isDefault: z.boolean().default(false),
});

export const translationInsertSchema = z.object({
  storeId: z.string().uuid(),
  subjectType: translationSubjectSchema,
  subjectId: z.string().uuid(),
  field: translationFieldSchema,
  locale: localeCodeSchema,
  sourceText: z.string().trim().min(1).max(10000),
  translatedText: z.string().trim().min(1).max(10000),
  aiJobId: z.string().uuid().nullable().optional(),
});

export const competitorKindSchema = z.enum(["price_check", "assortment", "gap"]);

export const competitorInsertSchema = z.object({
  storeId: z.string().uuid(),
  name: z.string().trim().min(1).max(100),
  websiteUrl: z.string().url().max(2000).nullable().optional(),
});

export const competitorProductInsertSchema = z.object({
  storeId: z.string().uuid(),
  competitorId: z.string().uuid(),
  productId: z.string().uuid().nullable().optional(),
  name: z.string().trim().min(1).max(100),
  priceMinor: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).default("INR"),
  url: z.string().url().max(2000).nullable().optional(),
});

export const competitorPriceInsertSchema = z.object({
  storeId: z.string().uuid(),
  competitorId: z.string().uuid(),
  productId: z.string().uuid().nullable().optional(),
  priceMinor: z.number().int().min(0),
  currency: z.string().length(3).default("INR"),
  source: z.enum(["manual", "test"]).default("manual"),
});

export const competitorReportFindingsSchema = z.array(
  z.object({ label: z.string().trim().min(1).max(80), value: z.string().trim().min(1).max(500) }),
).max(50);

export const voiceAssetKindSchema = z.enum(["tts", "voice_note"]);

export const voiceAssetSubjectSchema = z.enum(["product", "page", "post", "store"]);

export const draftVoiceDescriptionSchema = z.object({
  storeId: z.string().uuid(),
  subjectType: voiceAssetSubjectSchema,
  subjectId: z.string().uuid(),
  language: localeCodeSchema.default("hi"),
  text: z.string().trim().min(1).max(5000).nullable().optional(),
});

export const draftVoiceNoteSchema = z.object({
  storeId: z.string().uuid(),
  subjectType: voiceAssetSubjectSchema,
  subjectId: z.string().uuid(),
  language: localeCodeSchema.default("hi"),
  audioRef: z.string().trim().min(1).max(500),
});

export const adPlatformSchema = z.enum([
  "google", "meta", "microsoft", "tiktok", "pinterest", "snapchat", "amazon_ads", "walmart",
  "ebay_ads", "etsy_ads", "mercado_ads", "flipkart_ads", "meesho_ads", "shopee_ads", "lazada_ads",
  "reddit", "linkedin", "criteo", "taboola", "outbrain", "baidu", "tencent", "naver", "kakao",
  "yandex", "line_ads", "x_ads", "amazon_dsp", "the_trade_desk", "dv360", "test", "other",
]);

export const adCampaignInsertSchema = z.object({
  storeId: z.string().uuid(),
  platform: adPlatformSchema,
  name: z.string().trim().min(1).max(100),
  dailyBudgetMinor: z.number().int().min(0).nullable().optional(),
  currency: z.string().length(3).default("INR"),
});

export const adMetricsInsertSchema = z.object({
  storeId: z.string().uuid(),
  campaignId: z.string().uuid(),
  metricDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  spendMinor: z.number().int().min(0).default(0),
  impressions: z.number().int().min(0).default(0),
  clicks: z.number().int().min(0).default(0),
  conversions: z.number().int().min(0).default(0),
  revenueMinor: z.number().int().min(0).default(0),
  source: z.enum(["manual", "test", "import", "api"]).default("manual"),
});

export const adRecommendationKindSchema = z.enum(["budget_shift", "bid", "creative", "underperforming", "ad_copy"]);

export const aiProviderSchema = z.enum(["test"]);
export const aiJobKindSchema = z.enum(["text", "image", "video", "speech", "transcribe", "translate"]);
export const aiContentKindSchema = z.enum([
  "a_plus", "size_chart", "translation", "image", "logo", "video", "voice", "ad_copy", "competitor_summary",
]);
export const aiContentSubjectSchema = z.enum(["product", "store", "collection", "competitor", "campaign"]);

export const aiJobInsertSchema = z.object({
  storeId: uuidSchema.nullable().optional(),
  kind: aiJobKindSchema,
  provider: aiProviderSchema,
  input: z.record(z.string(), z.unknown()).default({}),
});

export const aiContentInsertSchema = z.object({
  storeId: uuidSchema.nullable().optional(),
  kind: aiContentKindSchema,
  subjectType: aiContentSubjectSchema,
  subjectId: uuidSchema.nullable().optional(),
  jobId: uuidSchema.nullable().optional(),
  body: z.record(z.string(), z.unknown()).default({}),
});

// Provider I/O: every adapter — test or real — speaks these shapes, so a
// provider swap never touches a caller. `test: true` marks test-adapter
// output; real output must carry `test: false` and never the [TEST] tag.
export const aiTextInputSchema = z.object({ prompt: z.string().trim().min(1).max(10000) });
export const aiTextOutputSchema = z.object({ text: z.string().min(1), provider: z.string().min(1), test: z.boolean() });
export const aiImageInputSchema = z.object({
  prompt: z.string().trim().min(1).max(2000),
  width: z.number().int().min(64).max(4096).default(1024),
  height: z.number().int().min(64).max(4096).default(1024),
});
export const aiImageOutputSchema = z.object({
  url: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  provider: z.string().min(1),
  test: z.boolean(),
});
export const aiVideoInputSchema = z.object({ prompt: z.string().trim().min(1).max(2000) });
export const aiVideoOutputSchema = z.object({
  storyboard: z.array(z.object({ scene: z.number().int().positive(), caption: z.string().min(1) })).min(1),
  provider: z.string().min(1),
  test: z.boolean(),
});
export const aiSpeechInputSchema = z.object({ text: z.string().trim().min(1).max(5000), language: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/) });
export const aiSpeechOutputSchema = z.object({
  text: z.string().min(1),
  language: z.string().min(2),
  audioBase64: z.string().nullable(),
  provider: z.string().min(1),
  test: z.boolean(),
});
export const aiTranscribeInputSchema = z.object({ audioRef: z.string().trim().min(1).max(500) });
export const aiTranscribeOutputSchema = z.object({ text: z.string().min(1), provider: z.string().min(1), test: z.boolean() });
export const aiTranslateInputSchema = z.object({
  text: z.string().trim().min(1).max(10000),
  targetLanguage: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
});
export const aiTranslateOutputSchema = z.object({
  text: z.string().min(1),
  sourceLanguage: z.string().nullable(),
  targetLanguage: z.string().min(2),
  provider: z.string().min(1),
  test: z.boolean(),
});

export const announcementInsertSchema = z.object({
  storeId: uuidSchema,
  message: z.string().trim().min(1).max(500),
  ctaLabel: z.string().trim().min(1).max(100).nullable().optional(),
  ctaHref: z.string().trim().max(500).nullable().optional(),
  startsAt: z.string().datetime({ offset: true }).nullable().optional(),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  status: z.enum(["draft", "published", "archived"]).default("draft"),
  sortOrder: z.number().int().default(0),
});

export const collectionProductInsertSchema = z.object({
  productId: uuidSchema,
  position: z.number().int().default(0),
});

export const pageInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  storeId: uuidSchema,
  slug: pageSlugSchema,
  title: z.string().trim().min(1).max(200),
  status: z.enum(["draft", "published", "archived"]).default("draft"),
});

const heroSettingsSchema = z.object({
  type: z.literal("hero"),
  heading: z.string().trim().min(1).max(200),
  subheading: z.string().trim().max(500).optional(),
  ctaLabel: z.string().trim().max(100).optional(),
  ctaHref: z.string().max(500).optional(),
  imageUrl: z.string().url().optional(),
});

const productGridSettingsSchema = z.object({
  type: z.literal("product_grid"),
  title: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(24).default(8),
});

const textSettingsSchema = z.object({
  type: z.literal("text"),
  body: z.string().min(1).max(10000),
  align: z.enum(["left", "center", "right"]).default("left"),
});

const imageSettingsSchema = z.object({
  type: z.literal("image"),
  src: z.string().url(),
  alt: z.string().max(500).optional(),
  caption: z.string().max(500).optional(),
});

const spacerSettingsSchema = z.object({
  type: z.literal("spacer"),
  heightPx: z.number().int().min(8).max(240).default(24),
});

// Wave 0060 homepage block types. Each reads only the settings
// renderBlock uses (title, plus lines for trust and heading/text
// for newsletter); the data itself always comes from real rows
// (order lines, approved bundles/reviews, published posts, active
// promotions) — never from settings.
const titledBlockSettingsSchema = (type) =>
  z.object({
    type: z.literal(type),
    title: z.string().trim().max(200).optional(),
  });

const categoryGridSettingsSchema = titledBlockSettingsSchema("category_grid");
const trendingSettingsSchema = titledBlockSettingsSchema("trending");
const bestSellersSettingsSchema = titledBlockSettingsSchema("best_sellers");
const bundlesSettingsSchema = titledBlockSettingsSchema("bundles");
const newArrivalsSettingsSchema = titledBlockSettingsSchema("new_arrivals");
const reviewsSettingsSchema = titledBlockSettingsSchema("reviews");
const shoppableVideoSettingsSchema = titledBlockSettingsSchema("shoppable_video");
const guidesSettingsSchema = titledBlockSettingsSchema("guides");
const dealsSettingsSchema = titledBlockSettingsSchema("deals");

const trustSettingsSchema = z.object({
  type: z.literal("trust"),
  title: z.string().trim().max(200).optional(),
  // The owner's own promises only — a promise the owner did not
  // write is never rendered.
  lines: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
});

const newsletterSettingsSchema = z.object({
  type: z.literal("newsletter"),
  heading: z.string().trim().max(200).optional(),
  text: z.string().trim().max(500).optional(),
});

export const pageBlockTypeSchema = z.enum([
  "hero",
  "product_grid",
  "text",
  "image",
  "spacer",
  "category_grid",
  "trending",
  "best_sellers",
  "bundles",
  "new_arrivals",
  "reviews",
  "shoppable_video",
  "trust",
  "guides",
  "newsletter",
  "deals",
]);

export const pageBlockSettingsSchema = z.discriminatedUnion("type", [
  heroSettingsSchema,
  productGridSettingsSchema,
  textSettingsSchema,
  imageSettingsSchema,
  spacerSettingsSchema,
  categoryGridSettingsSchema,
  trendingSettingsSchema,
  bestSellersSettingsSchema,
  bundlesSettingsSchema,
  newArrivalsSettingsSchema,
  reviewsSettingsSchema,
  shoppableVideoSettingsSchema,
  trustSettingsSchema,
  guidesSettingsSchema,
  newsletterSettingsSchema,
  dealsSettingsSchema,
]);

export const pageBlockInsertSchema = z
  .object({
    id: uuidSchema.optional(),
    orgId: uuidSchema,
    pageId: uuidSchema,
    type: pageBlockTypeSchema,
    position: z.number().int().min(0),
    settings: pageBlockSettingsSchema,
  })
  .refine((v) => v.settings.type === v.type, { message: "settings.type must match the block type" });

export const traceSpanSchema = z.object({
  orgId: uuidSchema,
  traceId: z.string().min(1).max(128),
  spanId: z.string().min(1).max(64),
  parentSpanId: z.string().min(1).max(64).optional(),
  service: z.string().min(1).max(200),
  operation: z.string().min(1).max(500),
  startedAt: z.date(),
  endedAt: z.date().optional(),
  status: z.enum(["ok", "error"]).default("ok"),
  errorCode: z.string().min(1).max(300).optional(),
  attributes: z.record(z.string(), z.unknown()).default({}),
});

export const redirectInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  storeId: uuidSchema,
  sourcePath: z.string().startsWith("/").max(500),
  targetPath: z.string().startsWith("/").max(500),
  statusCode: z.enum([301, 302]).default(301),
});

// The tokens a theme actually stores: the wizard's default theme
// stores {} and an owner may save a partial theme. Every part is
// optional here, but a present value is still fenced (a non-hex
// color fails); resolveTokens merges the defaults at render time.
export const partialThemeTokensSchema = z.object({
  colors: themeColorsSchema.partial(),
  fonts: themeFontsSchema.partial(),
  spacing: themeSpacingSchema.partial(),
}).partial();

export const siteRevisionSnapshotSchema = z.object({
  themes: z.array(z.object({
    name: z.string().trim().min(1).max(200),
    tokens: partialThemeTokensSchema,
    isActive: z.boolean(),
  })),
  pages: z.array(z.object({
    slug: pageSlugSchema,
    title: z.string().trim().min(1).max(200),
    status: z.enum(["draft", "published", "archived"]),
    blocks: z.array(z.object({
      type: pageBlockTypeSchema,
      position: z.number().int().min(0),
      settings: pageBlockSettingsSchema,
    })),
  })),
});

export const siteRevisionInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  storeId: uuidSchema,
  revisionNumber: z.number().int().min(1),
  status: z.enum(["draft", "published", "superseded", "archived"]).default("draft"),
  snapshot: siteRevisionSnapshotSchema,
  note: z.string().trim().max(500).optional(),
  createdBy: uuidSchema.optional(),
});

export const storeFlagInsertSchema = z.object({
  id: uuidSchema.optional(),
  orgId: uuidSchema,
  storeId: uuidSchema,
  key: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "a flag key is a lowercase slug"),
  enabled: z.boolean().default(true),
});

export const promotionRuleSchema = z.object({
  scope: z.enum(["product", "collection", "category", "cart"]),
  targetId: z.string().uuid().nullable().optional(),
  discountBps: z.number().int().min(0).max(10000).nullable().optional(),
  discountMinor: z.number().int().nonnegative().nullable().optional(),
  buyQty: z.number().int().positive().nullable().optional(),
  getQty: z.number().int().positive().nullable().optional(),
  getDiscountBps: z.number().int().min(0).max(10000).nullable().optional(),
  bundlePriceMinor: z.number().int().nonnegative().nullable().optional(),
});

export const createPromotionBodySchema = z.object({
  storeId: z.string().uuid(),
  code: z.string().regex(/^[A-Z0-9][A-Z0-9-]{0,49}$/).nullable().optional(),
  name: z.string().min(1),
  kind: z.enum(["percentage_discount", "fixed_discount", "threshold_discount", "buy_x_get_y", "bundle_price"]),
  startsAt: z.string().datetime({ offset: true }).nullable().optional(),
  endsAt: z.string().datetime({ offset: true }).nullable().optional(),
  priority: z.number().int().default(0),
  stackable: z.boolean().default(false),
  maxUses: z.number().int().positive().nullable().optional(),
  maxUsesPerCustomer: z.number().int().positive().nullable().optional(),
  minSubtotalMinor: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().length(3),
  rules: z.array(promotionRuleSchema).min(1),
});
