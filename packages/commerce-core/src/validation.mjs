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
