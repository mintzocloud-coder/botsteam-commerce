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
  customerRef: z.string().min(1).max(300).optional(),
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
