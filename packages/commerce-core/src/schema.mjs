// @botsteam-commerce/commerce-core — Drizzle schema mirror for P1-01.
// Authority for DDL + RLS is migrations/0001_p1_01_org_store.sql; this file
// is the typed mirror. src/index.test.mjs asserts they match (drift test).
// No I/O here: pure table definitions.

import { pgTable, uuid, text, varchar, boolean, char, timestamp, date, integer, bigint, numeric, jsonb, uniqueIndex, index, primaryKey } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const brands = pgTable(
  "brands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("brands_org_slug_unique").on(t.orgId, t.slug), index("brands_org_id_idx").on(t.orgId)],
);

export const stores = pgTable(
  "stores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    brandId: uuid("brand_id")
      .notNull()
      .references(() => brands.id, { onDelete: "restrict" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    defaultCurrency: char("default_currency", { length: 3 }).notNull(),
    defaultCountry: char("default_country", { length: 2 }),
    defaultLocale: text("default_locale").notNull().default("en-US"),
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("stores_org_slug_unique").on(t.orgId, t.slug),
    index("stores_org_id_idx").on(t.orgId),
    index("stores_brand_id_idx").on(t.brandId),
  ],
);

export const domains = pgTable(
  "domains",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    hostname: text("hostname").notNull().unique(),
    isPrimary: boolean("is_primary").notNull().default(false),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // P2-01: denormalized org (pinned by the pin_domain_org trigger)
    // so the domain resolver can find the org without reading the
    // FORCED stores table. Nullable in the DDL only so pre-existing
    // rows don't block the migration; the trigger guarantees it.
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("domains_store_id_idx").on(t.storeId),
    uniqueIndex("domains_one_primary_per_store").on(t.storeId).where(sql`is_primary`),
    index("domains_org_id_idx").on(t.orgId),
  ],
);

export const merchants = pgTable(
  "merchants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    legalName: text("legal_name").notNull(),
    country: char("country", { length: 2 }).notNull(),
    taxId: text("tax_id"),
    kycStatus: text("kyc_status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("merchants_org_id_idx").on(t.orgId)],
);

export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    role: text("role").notNull().default("member"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("organization_members_org_user_unique").on(t.orgId, t.userId),
    index("organization_members_org_id_idx").on(t.orgId),
  ],
);

// ---- P1-02: product / variant / supplier mapping ----

export const suppliers = pgTable(
  "suppliers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    adapter: text("adapter").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("suppliers_org_name_unique").on(t.orgId, t.name), index("suppliers_org_id_idx").on(t.orgId)],
);

export const supplierProducts = pgTable(
  "supplier_products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id, { onDelete: "cascade" }),
    supplierSku: text("supplier_sku").notNull(),
    title: text("title").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("supplier_products_supplier_sku_unique").on(t.supplierId, t.supplierSku),
    index("supplier_products_supplier_id_idx").on(t.supplierId),
  ],
);

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    brandId: uuid("brand_id").references(() => brands.id, { onDelete: "set null" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    status: text("status").notNull().default("draft"),
    productKind: text("product_kind").notNull().default("physical"),
    hsCode: text("hs_code"),
    countryOfOrigin: text("country_of_origin"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("products_store_slug_unique").on(t.storeId, t.slug),
    index("products_store_id_idx").on(t.storeId),
    index("products_brand_id_idx").on(t.brandId),
  ],
);

export const productVariants = pgTable(
  "product_variants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sku: text("sku").notNull(),
    title: text("title"),
    priceMinor: integer("price_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    compareAtMinor: integer("compare_at_minor"),
    weightGrams: integer("weight_grams"),
    availabilityKind: text("availability_kind").notNull().default("in_stock"),
    availableFrom: date("available_from"),
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("product_variants_product_sku_unique").on(t.productId, t.sku),
    index("product_variants_product_id_idx").on(t.productId),
  ],
);

export const productOptions = pgTable(
  "product_options",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("product_options_product_name_unique").on(t.productId, t.name),
    index("product_options_product_id_idx").on(t.productId),
  ],
);

export const productOptionValues = pgTable(
  "product_option_values",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    optionId: uuid("option_id")
      .notNull()
      .references(() => productOptions.id, { onDelete: "cascade" }),
    value: text("value").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("product_option_values_option_value_unique").on(t.optionId, t.value),
    index("product_option_values_option_id_idx").on(t.optionId),
  ],
);

export const variantOptionValues = pgTable(
  "variant_option_values",
  {
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    optionValueId: uuid("option_value_id")
      .notNull()
      .references(() => productOptionValues.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.variantId, t.optionValueId] }),
    index("variant_option_values_option_value_id_idx").on(t.optionValueId),
  ],
);

export const supplierOffers = pgTable(
  "supplier_offers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    supplierProductId: uuid("supplier_product_id")
      .notNull()
      .references(() => supplierProducts.id, { onDelete: "cascade" }),
    costMinor: integer("cost_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    leadTimeDays: integer("lead_time_days"),
    moq: integer("moq").notNull().default(1),
    stockStatus: text("stock_status").notNull().default("unknown"),
    isPrimary: boolean("is_primary").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("supplier_offers_variant_supplier_product_unique").on(t.variantId, t.supplierProductId),
    index("supplier_offers_variant_id_idx").on(t.variantId),
    index("supplier_offers_supplier_product_id_idx").on(t.supplierProductId),
    uniqueIndex("supplier_offers_one_primary_per_variant").on(t.variantId).where(sql`is_primary`),
  ],
);

// ---- P1-03: cart / checkout / price quote ----

export const carts = pgTable(
  "carts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    sessionTokenHash: text("session_token_hash").notNull().unique(),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    currency: char("currency", { length: 3 }).notNull(),
    status: text("status").notNull().default("active"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    couponCode: text("coupon_code"),
  },
  (t) => [index("carts_store_id_idx").on(t.storeId)],
);

export const cartItems = pgTable(
  "cart_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    quantity: integer("quantity").notNull(),
    unitPriceMinor: integer("unit_price_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("cart_items_cart_variant_unique").on(t.cartId, t.variantId),
    index("cart_items_cart_id_idx").on(t.cartId),
    index("cart_items_variant_id_idx").on(t.variantId),
  ],
);

export const priceQuotes = pgTable(
  "price_quotes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    unitPriceMinor: integer("unit_price_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    compareAtMinor: integer("compare_at_minor"),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull().defaultNow(),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    issuedBy: text("issued_by").notNull().default("system"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("price_quotes_variant_id_idx").on(t.variantId)],
);

export const checkoutSessions = pgTable(
  "checkout_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cartId: uuid("cart_id")
      .notNull()
      .unique()
      .references(() => carts.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("created"),
    totalMinor: integer("total_minor").notNull().default(0),
    currency: char("currency", { length: 3 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    paymentIntentRef: text("payment_intent_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("checkout_sessions_cart_id_idx").on(t.cartId)],
);

export const checkoutLines = pgTable(
  "checkout_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    checkoutId: uuid("checkout_id")
      .notNull()
      .references(() => checkoutSessions.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    quoteId: uuid("quote_id")
      .notNull()
      .references(() => priceQuotes.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull(),
    unitPriceMinor: integer("unit_price_minor").notNull(),
    lineTotalMinor: integer("line_total_minor").generatedAlwaysAs(sql`unit_price_minor * quantity`),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("checkout_lines_checkout_variant_unique").on(t.checkoutId, t.variantId),
    index("checkout_lines_checkout_id_idx").on(t.checkoutId),
    index("checkout_lines_variant_id_idx").on(t.variantId),
    index("checkout_lines_quote_id_idx").on(t.quoteId),
  ],
);

// ---- P1-04: order / payment / supplier / refund state axes + events ----

// Global state-machine config (no org scope, no RLS — SELECT-only for the app).
export const stateTransitions = pgTable(
  "state_transitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entity: text("entity").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status").notNull(),
  },
  (t) => [uniqueIndex("state_transitions_entity_from_to_unique").on(t.entity, t.fromStatus, t.toStatus)],
);

export const merchantOrders = pgTable(
  "merchant_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    checkoutId: uuid("checkout_id")
      .notNull()
      .references(() => checkoutSessions.id, { onDelete: "restrict" }),
    orderNumber: text("order_number").notNull(),
    status: text("status").notNull().default("placed"),
    totalMinor: integer("total_minor").notNull().default(0),
    currency: char("currency", { length: 3 }).notNull(),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    freightMinor: integer("freight_minor").notNull().default(0),
    taxMinor: integer("tax_minor").notNull().default(0),
    discountMinor: integer("discount_minor").notNull().default(0),
    priceQuoteId: uuid("price_quote_id").references(() => checkoutPriceQuotes.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("merchant_orders_store_order_number_unique").on(t.storeId, t.orderNumber),
    index("merchant_orders_store_id_idx").on(t.storeId),
    index("merchant_orders_checkout_id_idx").on(t.checkoutId),
  ],
);

export const shippingRules = pgTable(
  "shipping_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    country: char("country", { length: 2 }).notNull(),
    rateMinor: integer("rate_minor").notNull(),
    freeAboveMinor: integer("free_above_minor"),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("shipping_rules_store_country_unique").on(t.storeId, t.country)],
);

export const taxRules = pgTable(
  "tax_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    country: char("country", { length: 2 }).notNull(),
    name: text("name").notNull(),
    rateBps: integer("rate_bps").notNull(),
    inclusive: boolean("inclusive").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("tax_rules_store_country_unique").on(t.storeId, t.country)],
);

export const checkoutPriceQuotes = pgTable(
  "checkout_price_quotes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    checkoutId: uuid("checkout_id")
      .notNull()
      .references(() => checkoutSessions.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    currency: char("currency", { length: 3 }).notNull(),
    country: char("country", { length: 2 }).notNull(),
    subtotalMinor: integer("subtotal_minor").notNull(),
    freightMinor: integer("freight_minor").notNull(),
    taxMinor: integer("tax_minor").notNull(),
    discountMinor: integer("discount_minor").notNull().default(0),
    totalMinor: integer("total_minor").notNull(),
    shippingRuleId: uuid("shipping_rule_id").references(() => shippingRules.id, { onDelete: "set null" }),
    taxRuleId: uuid("tax_rule_id").references(() => taxRules.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    hash: text("hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("checkout_price_quotes_checkout_id_idx").on(t.checkoutId)],
);

export const merchantOrderLines = pgTable(
  "merchant_order_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    quoteId: uuid("quote_id")
      .notNull()
      .references(() => priceQuotes.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull(),
    unitPriceMinor: integer("unit_price_minor").notNull(),
    lineTotalMinor: integer("line_total_minor").generatedAlwaysAs(sql`unit_price_minor * quantity`),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("merchant_order_lines_order_variant_unique").on(t.orderId, t.variantId),
    index("merchant_order_lines_order_id_idx").on(t.orderId),
  ],
);

export const paymentIntents = pgTable(
  "payment_intents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerIntentId: text("provider_intent_id"),
    amountMinor: integer("amount_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    status: text("status").notNull().default("created"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("payment_intents_order_id_idx").on(t.orderId)],
);

export const collections = pgTable(
  "collections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status").notNull().default("draft"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("collections_store_kind_slug_unique").on(t.storeId, t.kind, t.slug),
    index("collections_store_kind_idx").on(t.storeId, t.kind),
  ],
);

export const collectionProducts = pgTable(
  "collection_products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    collectionId: uuid("collection_id")
      .notNull()
      .references(() => collections.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("collection_products_collection_product_unique").on(t.collectionId, t.productId),
    index("collection_products_collection_idx").on(t.collectionId, t.position),
  ],
);

export const announcements = pgTable(
  "announcements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    message: text("message").notNull(),
    ctaLabel: text("cta_label"),
    ctaHref: text("cta_href"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    status: text("status").notNull().default("draft"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("announcements_store_idx").on(t.storeId, t.status, t.sortOrder)],
);

export const wishlistItems = pgTable(
  "wishlist_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    ownerHash: text("owner_hash").notNull(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id").references(() => productVariants.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("wishlist_items_store_owner_product_unique").on(t.storeId, t.ownerHash, t.productId),
    index("wishlist_items_owner_idx").on(t.storeId, t.ownerHash),
  ],
);

export const paymentIntentRefs = pgTable(
  "payment_intent_refs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    paymentIntentId: uuid("payment_intent_id")
      .notNull()
      .references(() => paymentIntents.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerIntentId: text("provider_intent_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("payment_intent_refs_provider_ref_unique").on(t.provider, t.providerIntentId)],
);

export const paymentEvents = pgTable(
  "payment_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    paymentIntentId: uuid("payment_intent_id")
      .notNull()
      .references(() => paymentIntents.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    providerEventId: text("provider_event_id"),
    amountMinor: integer("amount_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    payload: jsonb("payload"),
    applied: boolean("applied").notNull().default(true),
    applyError: text("apply_error"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("payment_events_intent_provider_event_unique").on(t.paymentIntentId, t.providerEventId),
    index("payment_events_intent_id_idx").on(t.paymentIntentId),
  ],
);

export const supplierPurchases = pgTable(
  "supplier_purchases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id, { onDelete: "cascade" }),
    supplierOrderRef: text("supplier_order_ref"),
    status: text("status").notNull().default("draft"),
    costMinor: integer("cost_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("supplier_purchases_order_supplier_unique").on(t.orderId, t.supplierId),
    index("supplier_purchases_order_id_idx").on(t.orderId),
    index("supplier_purchases_supplier_id_idx").on(t.supplierId),
  ],
);

export const fulfillments = pgTable(
  "fulfillments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    supplierPurchaseId: uuid("supplier_purchase_id")
      .notNull()
      .references(() => supplierPurchases.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    trackingNumber: text("tracking_number"),
    carrier: text("carrier"),
    shippedAt: timestamp("shipped_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("fulfillments_order_id_idx").on(t.orderId)],
);

export const trackingEvents = pgTable(
  "tracking_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fulfillmentId: uuid("fulfillment_id")
      .notNull()
      .references(() => fulfillments.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    location: text("location"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("tracking_events_fulfillment_id_idx").on(t.fulfillmentId)],
);

export const returnRequests = pgTable(
  "return_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("requested"),
    requestedBy: text("requested_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("return_requests_order_id_idx").on(t.orderId)],
);

export const refunds = pgTable(
  "refunds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    returnRequestId: uuid("return_request_id").references(() => returnRequests.id, { onDelete: "set null" }),
    paymentIntentId: uuid("payment_intent_id")
      .notNull()
      .references(() => paymentIntents.id, { onDelete: "cascade" }),
    amountMinor: integer("amount_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    status: text("status").notNull().default("pending"),
    providerRefundId: text("provider_refund_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("refunds_order_id_idx").on(t.orderId),
    index("refunds_payment_intent_id_idx").on(t.paymentIntentId),
  ],
);

// ---- P3-07: chargebacks (bank-initiated disputes) ----
export const chargebacks = pgTable(
  "chargebacks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    paymentIntentId: uuid("payment_intent_id")
      .notNull()
      .references(() => paymentIntents.id, { onDelete: "cascade" }),
    amountMinor: integer("amount_minor").notNull(),
    feeMinor: integer("fee_minor").notNull().default(0),
    currency: char("currency", { length: 3 }).notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("opened"),
    providerChargebackId: text("provider_chargeback_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("chargebacks_provider_id_unique").on(t.providerChargebackId),
    index("chargebacks_order_id_idx").on(t.orderId),
    index("chargebacks_payment_intent_id_idx").on(t.paymentIntentId),
  ],
);

// ---- P3-08: settlement import and reconciliation ----
export const settlementBatches = pgTable(
  "settlement_batches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    batchId: text("batch_id").notNull(),
    rangeStart: timestamp("range_start", { withTimezone: true }).notNull(),
    rangeEnd: timestamp("range_end", { withTimezone: true }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    capturedMinor: integer("captured_minor").notNull(),
    refundedMinor: integer("refunded_minor").notNull(),
    feesMinor: integer("fees_minor").notNull(),
    payoutMinor: integer("payout_minor").notNull(),
    settlementCount: integer("settlement_count").notNull(),
    capturedDeltaMinor: integer("captured_delta_minor").notNull().default(0),
    refundedDeltaMinor: integer("refunded_delta_minor").notNull().default(0),
    feesDeltaMinor: integer("fees_delta_minor").notNull().default(0),
    payoutDeltaMinor: integer("payout_delta_minor").notNull().default(0),
    countDelta: integer("count_delta").notNull().default(0),
    status: text("status").notNull().default("variance"),
    resolutionNote: text("resolution_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("settlement_batches_org_provider_batch_unique").on(t.orgId, t.provider, t.batchId),
    index("settlement_batches_org_id_idx").on(t.orgId),
  ],
);

export const settlementLines = pgTable(
  "settlement_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    batchId: uuid("batch_id")
      .notNull()
      .references(() => settlementBatches.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    refType: text("ref_type").notNull(),
    ref: text("ref").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    feeMinor: integer("fee_minor").notNull().default(0),
    taxMinor: integer("tax_minor").notNull().default(0),
    status: text("status").notNull().default("unverified"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("settlement_lines_batch_id_idx").on(t.batchId)],
);

// ---- Phase 3 remainder: supplier capability matrix ----
export const supplierCapabilities = pgTable(
  "supplier_capabilities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id, { onDelete: "cascade" }),
    capability: text("capability").notNull(),
    status: text("status").notNull().default("unverified"),
    scope: jsonb("scope").notNull().default({ countries: [], currencies: [] }),
    proof: text("proof"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedBy: text("verified_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("supplier_capabilities_org_supplier_capability_unique").on(t.orgId, t.supplierId, t.capability),
    index("supplier_capabilities_supplier_id_idx").on(t.supplierId),
  ],
);

// ---- P5 analytics foundation ----
export const analyticsFacts = pgTable(
  "analytics_facts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    source: text("source").notNull(),
    sourceEventId: text("source_event_id").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    payload: jsonb("payload").notNull().default({}),
    quality: text("quality").notNull().default("on_time"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("analytics_facts_org_source_event_unique").on(t.orgId, t.source, t.sourceEventId),
    index("analytics_facts_org_event_idx").on(t.orgId, t.eventType, t.occurredAt),
  ],
);

export const orderMargins = pgTable(
  "order_margins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => merchantOrders.id, { onDelete: "cascade" }),
    currency: char("currency", { length: 3 }).notNull(),
    revenueMinor: integer("revenue_minor"),
    refundedMinor: integer("refunded_minor"),
    chargebackMinor: integer("chargeback_minor"),
    supplierCostMinor: integer("supplier_cost_minor"),
    freightMinor: integer("freight_minor"),
    taxMinor: integer("tax_minor"),
    pspFeesMinor: integer("psp_fees_minor"),
    realizedMarginMinor: integer("realized_margin_minor"),
    marginStatus: text("margin_status").notNull().default("partial"),
    lineage: jsonb("lineage").notNull().default({}),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("order_margins_org_order_unique").on(t.orgId, t.orderId),
    index("order_margins_org_id_idx").on(t.orgId),
  ],
);

export const metricDefinitions = pgTable(
  "metric_definitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    unit: text("unit").notNull(),
    zeroDenominator: text("zero_denominator").notNull().default("zero"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("metric_definitions_org_name_unique").on(t.orgId, t.name),
    index("metric_definitions_org_id_idx").on(t.orgId),
  ],
);

// ---- Phase 4 v1: AI Business Manager ----
export const aiAgents = pgTable(
  "ai_agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    department: text("department").notNull(),
    model: text("model").notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ai_agents_org_department_unique").on(t.orgId, t.department), index("ai_agents_org_id_idx").on(t.orgId)],
);

export const aiPolicies = pgTable(
  "ai_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    authorityMode: text("authority_mode").notNull().default("supervised_autonomy"),
    marginFloorBps: integer("margin_floor_bps").notNull().default(1000),
    dailyAdBudgetMinor: integer("daily_ad_budget_minor").notNull().default(0),
    priceMinBps: integer("price_min_bps").notNull().default(0),
    priceMaxBps: integer("price_max_bps").notNull().default(20000),
    approvedSuppliers: jsonb("approved_suppliers").notNull().default([]),
    allowedRegions: jsonb("allowed_regions").notNull().default([]),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("ai_policies_org_mode_unique").on(t.orgId, t.authorityMode), index("ai_policies_org_id_idx").on(t.orgId)],
);

export const aiOpportunities = pgTable(
  "ai_opportunities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    title: text("title").notNull(),
    scores: jsonb("scores").notNull().default({}),
    status: text("status").notNull().default("new"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_opportunities_org_status_idx").on(t.orgId, t.status)],
);

export const aiActionPlans = pgTable(
  "ai_action_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    opportunityId: uuid("opportunity_id").references(() => aiOpportunities.id, { onDelete: "set null" }),
    steps: jsonb("steps").notNull().default([]),
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_action_plans_org_id_idx").on(t.orgId)],
);

export const aiExecutions = pgTable(
  "ai_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    planId: uuid("plan_id").notNull().references(() => aiActionPlans.id, { onDelete: "cascade" }),
    stepIndex: integer("step_index").notNull(),
    stepKind: text("step_kind").notNull(),
    state: text("state").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    idempotencyKey: text("idempotency_key").notNull(),
    result: jsonb("result"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ai_executions_org_key_unique").on(t.orgId, t.idempotencyKey),
    index("ai_executions_plan_id_idx").on(t.planId),
  ],
);

export const aiApprovals = pgTable(
  "ai_approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    executionId: uuid("execution_id").references(() => aiExecutions.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    risk: text("risk").notNull().default("high"),
    summary: text("summary").notNull(),
    status: text("status").notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_approvals_org_status_idx").on(t.orgId, t.status)],
);

export const aiFinancialSnapshots = pgTable(
  "ai_financial_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    revenueMinor: integer("revenue_minor").notNull(),
    ordersPaid: integer("orders_paid").notNull(),
    realizedMarginMinor: integer("realized_margin_minor").notNull(),
    refundRate: numeric("refund_rate", { precision: 10, scale: 6 }).notNull().default("0"),
    data: jsonb("data").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ai_snapshots_org_period_unique").on(t.orgId, t.periodStart, t.periodEnd, t.currency),
    index("ai_snapshots_org_id_idx").on(t.orgId),
  ],
);

export const aiAlerts = pgTable(
  "ai_alerts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    trigger: text("trigger").notNull(),
    severity: text("severity").notNull().default("medium"),
    status: text("status").notNull().default("open"),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_alerts_org_status_idx").on(t.orgId, t.status)],
);

// ---- P1-05: audit / inbox / outbox / event journal ----

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    actorType: text("actor_type").notNull(),
    actorRef: text("actor_ref"),
    entityType: text("entity_type").notNull(),
    entityId: uuid("entity_id"),
    action: text("action").notNull(),
    details: jsonb("details"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    traceId: text("trace_id"),
  },
  (t) => [index("audit_events_org_entity_idx").on(t.orgId, t.entityType, t.entityId, t.createdAt)],
);

// ---- P1-12: observability — trace events ----

export const traceEvents = pgTable(
  "trace_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    traceId: text("trace_id").notNull(),
    spanId: text("span_id").notNull(),
    parentSpanId: text("parent_span_id"),
    service: text("service").notNull(),
    operation: text("operation").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationMs: integer("duration_ms").generatedAlwaysAs(
      sql`CASE WHEN ended_at IS NULL THEN NULL ELSE CAST(EXTRACT(EPOCH FROM (ended_at - started_at)) * 1000 AS INTEGER) END`,
    ),
    status: text("status").notNull().default("ok"),
    errorCode: text("error_code"),
    attributes: jsonb("attributes").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("trace_events_org_trace_span_unique").on(t.orgId, t.traceId, t.spanId),
    index("trace_events_org_trace_idx").on(t.orgId, t.traceId),
    index("trace_events_trace_started_idx").on(t.traceId, t.startedAt),
  ],
);

// ---- P2-02: theme tokens + page/block schema ----

export const themes = pgTable(
  "themes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokens: jsonb("tokens").notNull().default(sql`'{}'::jsonb`),
    isActive: boolean("is_active").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("themes_one_active_per_store").on(t.storeId).where(sql`is_active`),
    index("themes_store_id_idx").on(t.storeId),
  ],
);

export const pages = pgTable(
  "pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pages_store_slug_unique").on(t.storeId, t.slug), index("pages_store_id_idx").on(t.storeId)],
);

export const pageBlocks = pgTable(
  "page_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    pageId: uuid("page_id")
      .notNull()
      .references(() => pages.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    position: integer("position").notNull(),
    settings: jsonb("settings").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("page_blocks_page_position_unique").on(t.pageId, t.position), index("page_blocks_page_id_idx").on(t.pageId)],
);

export const inboxMessages = pgTable(
  "inbox_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    messageId: text("message_id").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload"),
    status: text("status").notNull().default("received"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("inbox_messages_org_provider_message_unique").on(t.orgId, t.provider, t.messageId),
    index("inbox_messages_org_provider_idx").on(t.orgId, t.provider, t.status),
  ],
);

export const outboxMessages = pgTable(
  "outbox_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    destination: text("destination").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload"),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("outbox_messages_org_key_unique").on(t.orgId, t.idempotencyKey),
    index("outbox_messages_claim_idx").on(t.status, t.nextAttemptAt, t.createdAt),
  ],
);

// ---- P1-06: balanced money ledger + FX ----

// Global FX rates (no org scope, no RLS — SELECT + INSERT for the app).
export const fxRates = pgTable(
  "fx_rates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    baseCurrency: char("base_currency", { length: 3 }).notNull(),
    quoteCurrency: char("quote_currency", { length: 3 }).notNull(),
    rate: numeric("rate", { precision: 18, scale: 8 }).notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull().defaultNow(),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("fx_rates_base_quote_from_unique").on(t.baseCurrency, t.quoteCurrency, t.validFrom),
    index("fx_rates_lookup_idx").on(t.baseCurrency, t.quoteCurrency, t.validFrom),
  ],
);

export const ledgerJournals = pgTable(
  "ledger_journals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    reportingCurrency: char("reporting_currency", { length: 3 }).notNull(),
    memo: text("memo"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ledger_journals_org_id_idx").on(t.orgId)],
);

export const ledgerAccounts = pgTable(
  "ledger_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    name: text("name").notNull(),
    accountType: text("account_type").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    isSystem: boolean("is_system").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("ledger_accounts_org_code_unique").on(t.orgId, t.code),
    index("ledger_accounts_org_id_idx").on(t.orgId),
  ],
);

export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    journalId: uuid("journal_id")
      .notNull()
      .references(() => ledgerJournals.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => ledgerAccounts.id, { onDelete: "cascade" }),
    entryType: text("entry_type").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    fxRate: numeric("fx_rate", { precision: 18, scale: 8 }),
    baseAmountMinor: bigint("base_amount_minor", { mode: "number" }),
    referenceType: text("reference_type"),
    referenceId: uuid("reference_id"),
    memo: text("memo"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ledger_entries_journal_id_idx").on(t.journalId),
    index("ledger_entries_account_id_idx").on(t.accountId),
    index("ledger_entries_org_reference_idx").on(t.orgId, t.referenceType, t.referenceId),
  ],
);

// ---- P1-07: owner roles + customer session boundaries ----

export const customers = pgTable(
  "customers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name"),
    phone: text("phone"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("customers_org_email_unique").on(t.orgId, t.email),
    index("customers_org_id_idx").on(t.orgId),
  ],
);

export const customerAddresses = pgTable(
  "customer_addresses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    label: text("label"),
    line1: text("line1").notNull(),
    line2: text("line2"),
    city: text("city").notNull(),
    state: text("state"),
    postalCode: text("postal_code"),
    country: char("country", { length: 2 }).notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("customer_addresses_customer_id_idx").on(t.customerId),
    uniqueIndex("customer_addresses_one_default_per_customer").on(t.customerId).where(sql`is_default`),
  ],
);

export const customerSessions = pgTable(
  "customer_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    sessionTokenHash: text("session_token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("customer_sessions_customer_id_idx").on(t.customerId),
    index("customer_sessions_token_hash_idx").on(t.sessionTokenHash),
  ],
);

export const ownerRoles = pgTable(
  "owner_roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("owner_roles_org_name_unique").on(t.orgId, t.name),
    index("owner_roles_org_id_idx").on(t.orgId),
  ],
);

export const rolePermissions = pgTable(
  "role_permissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roleId: uuid("role_id")
      .notNull()
      .references(() => ownerRoles.id, { onDelete: "cascade" }),
    permission: text("permission").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("role_permissions_role_permission_unique").on(t.roleId, t.permission),
    index("role_permissions_role_id_idx").on(t.roleId),
  ],
);

export const roleAssignments = pgTable(
  "role_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roleId: uuid("role_id")
      .notNull()
      .references(() => ownerRoles.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => organizationMembers.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("role_assignments_role_member_unique").on(t.roleId, t.memberId),
    index("role_assignments_member_id_idx").on(t.memberId),
  ],
);

// ---- P1-08: deterministic policy engine ----

export const policies = pgTable(
  "policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    action: text("action").notNull(),
    effect: text("effect").notNull(),
    priority: integer("priority").notNull().default(100),
    conditions: jsonb("conditions"),
    validFrom: timestamp("valid_from", { withTimezone: true }),
    validUntil: timestamp("valid_until", { withTimezone: true }),
    isActive: boolean("is_active").notNull().default(true),
    createdBy: uuid("created_by").references(() => organizationMembers.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("policies_org_name_unique").on(t.orgId, t.name),
    index("policies_org_action_priority_idx").on(t.orgId, t.action, t.priority),
  ],
);

export const policyDecisions = pgTable(
  "policy_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    policyId: uuid("policy_id").references(() => policies.id, { onDelete: "set null" }),
    action: text("action").notNull(),
    context: jsonb("context").notNull().default(sql`'{}'::jsonb`),
    decision: text("decision").notNull(),
    reason: text("reason").notNull(),
    evaluatedAt: timestamp("evaluated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("policy_decisions_org_evaluated_idx").on(t.orgId, t.evaluatedAt),
    index("policy_decisions_policy_id_idx").on(t.policyId),
  ],
);

// ---- P1-09: budget reservation + kill switches ----

export const budgets = pgTable(
  "budgets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").references(() => stores.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    period: text("period").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Drizzle 0.45.4 cannot express UNIQUE NULLS NOT DISTINCT, so
    // the mirror carries a plain lookup index and the uniqueness
    // lives in SQL only (migration 0009: UNIQUE NULLS NOT DISTINCT
    // on (org_id, store_id, scope, currency, period)). The budget
    // test asserts that index exists via pg_indexes.
    index("budgets_org_store_scope_currency_period_idx").on(t.orgId, t.storeId, t.scope, t.currency, t.period),
    index("budgets_org_id_idx").on(t.orgId),
  ],
);

export const budgetReservations = pgTable(
  "budget_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    budgetId: uuid("budget_id")
      .notNull()
      .references(() => budgets.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    referenceType: text("reference_type").notNull(),
    referenceId: uuid("reference_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    status: text("status").notNull().default("held"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("budget_reservations_budget_ref_unique").on(t.budgetId, t.referenceType, t.referenceId),
    index("budget_reservations_budget_id_idx").on(t.budgetId),
    index("budget_reservations_org_id_idx").on(t.orgId),
  ],
);

export const killSwitches = pgTable(
  "kill_switches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    reason: text("reason").notNull(),
    engagedBy: uuid("engaged_by").references(() => organizationMembers.id, { onDelete: "set null" }),
    engagedAt: timestamp("engaged_at", { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    releasedBy: uuid("released_by").references(() => organizationMembers.id, { onDelete: "set null" }),
  },
  (t) => [
    index("kill_switches_org_id_idx").on(t.orgId),
    uniqueIndex("kill_switches_one_active_per_scope").on(t.orgId, t.scope).where(sql`released_at IS NULL`),
  ],
);

// ---- P1-10: provider vault refs + error mapping ----

export const providerCredentials = pgTable(
  "provider_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    supplierId: uuid("supplier_id").references(() => suppliers.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerType: text("provider_type").notNull(),
    vaultRef: text("vault_ref").notNull(),
    label: text("label"),
    environment: text("environment").notNull(),
    status: text("status").notNull().default("active"),
    lastRotatedAt: timestamp("last_rotated_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => organizationMembers.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => organizationMembers.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("provider_credentials_org_provider_type_env_unique").on(t.orgId, t.provider, t.providerType, t.environment),
    index("provider_credentials_org_id_idx").on(t.orgId),
    index("provider_credentials_supplier_id_idx").on(t.supplierId),
  ],
);

export const providerErrorMap = pgTable(
  "provider_error_map",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    providerCode: text("provider_code").notNull(),
    category: text("category").notNull(),
    retryAfterSeconds: integer("retry_after_seconds"),
    messageTemplate: text("message_template").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("provider_error_map_provider_code_unique").on(t.provider, t.providerCode),
    index("provider_error_map_provider_idx").on(t.provider),
  ],
);

// ---- P1-11: owner sessions (the API's owner auth) ----

export const ownerSessions = pgTable(
  "owner_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => organizationMembers.id, { onDelete: "cascade" }),
    sessionTokenHash: text("session_token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("owner_sessions_member_id_idx").on(t.memberId),
    index("owner_sessions_token_hash_idx").on(t.sessionTokenHash),
  ],
);

export const redirects = pgTable(
  "redirects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    sourcePath: text("source_path").notNull(),
    targetPath: text("target_path").notNull(),
    statusCode: integer("status_code").notNull().default(301),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("redirects_store_source_unique").on(t.storeId, t.sourcePath),
    index("redirects_store_id_idx").on(t.storeId),
  ],
);

export const siteRevisions = pgTable(
  "site_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    revisionNumber: integer("revision_number").notNull(),
    status: text("status").notNull().default("draft"),
    snapshot: jsonb("snapshot").notNull(),
    note: text("note"),
    createdBy: uuid("created_by").references(() => organizationMembers.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("site_revisions_store_number_unique").on(t.storeId, t.revisionNumber),
    uniqueIndex("site_revisions_one_published_per_store").on(t.storeId).where(sql`status = 'published'`),
    index("site_revisions_store_id_idx").on(t.storeId),
  ],
);

export const storeFlags = pgTable(
  "store_flags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("store_flags_store_key_unique").on(t.storeId, t.key),
    index("store_flags_store_id_idx").on(t.storeId),
  ],
);

export const posts = pgTable(
  "posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull().default("draft"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("posts_store_slug_unique").on(t.storeId, t.slug),
    index("posts_store_status_idx").on(t.storeId, t.status, t.publishedAt),
  ],
);

export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").notNull().references(() => merchant_orders.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(),
    title: text("title"),
    body: text("body").notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("reviews_product_customer_order_unique").on(t.productId, t.customerId, t.orderId),
    index("reviews_product_status_idx").on(t.productId, t.status, t.createdAt),
  ],
);

export const aiJobs = pgTable(
  "ai_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").references(() => stores.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    provider: text("provider").notNull(),
    status: text("status").notNull().default("queued"),
    input: jsonb("input").notNull().default({}),
    output: jsonb("output"),
    error: text("error"),
    costMinor: integer("cost_minor"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_jobs_org_status_idx").on(t.orgId, t.status, t.createdAt)],
);

export const aiContents = pgTable(
  "ai_contents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").references(() => stores.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: uuid("subject_id"),
    jobId: uuid("job_id").references(() => aiJobs.id, { onDelete: "set null" }),
    body: jsonb("body").notNull().default({}),
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ai_contents_subject_idx").on(t.subjectType, t.subjectId, t.status, t.createdAt)],
);

export const invoices = pgTable(
  "invoices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").notNull().references(() => merchantOrders.id, { onDelete: "cascade" }),
    invoiceNumber: text("invoice_number").notNull().unique(),
    status: text("status").notNull().default("issued"),
    subtotalMinor: integer("subtotal_minor").notNull(),
    freightMinor: integer("freight_minor").notNull(),
    taxMinor: integer("tax_minor").notNull(),
    discountMinor: integer("discount_minor").notNull().default(0),
    totalMinor: integer("total_minor").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    taxRuleName: text("tax_rule_name"),
    taxRateBps: integer("tax_rate_bps"),
    taxCountry: char("tax_country", { length: 2 }),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("invoices_order_unique").on(t.orderId),
    index("invoices_order_idx").on(t.orderId),
  ],
);

export const competitors = pgTable(
  "competitors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    websiteUrl: text("website_url"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("competitors_store_idx").on(t.storeId)],
);

export const competitorProducts = pgTable(
  "competitor_products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    competitorId: uuid("competitor_id").notNull().references(() => competitors.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    priceMinor: bigint("price_minor", { mode: "number" }),
    currency: varchar("currency", { length: 3 }).notNull().default("INR"),
    url: text("url"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("competitor_products_competitor_idx").on(t.competitorId)],
);

export const competitorPrices = pgTable(
  "competitor_prices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    competitorId: uuid("competitor_id").notNull().references(() => competitors.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    priceMinor: bigint("price_minor", { mode: "number" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("INR"),
    source: text("source").notNull().default("manual"),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("competitor_prices_competitor_idx").on(t.competitorId, t.productId, t.observedAt)],
);

export const competitorReports = pgTable(
  "competitor_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    competitorId: uuid("competitor_id").notNull().references(() => competitors.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    summary: text("summary").notNull(),
    findings: jsonb("findings").notNull().default([]),
    status: text("status").notNull().default("draft"),
    aiJobId: uuid("ai_job_id").references(() => aiJobs.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("competitor_reports_competitor_idx").on(t.competitorId)],
);

export const voiceAssets = pgTable(
  "voice_assets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: uuid("subject_id").notNull(),
    kind: text("kind").notNull(),
    language: varchar("language", { length: 5 }).notNull().default("en"),
    transcript: text("transcript").notNull(),
    audioUrl: text("audio_url"),
    durationSeconds: integer("duration_seconds"),
    status: text("status").notNull().default("draft"),
    aiJobId: uuid("ai_job_id").references(() => aiJobs.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("voice_assets_subject_idx").on(t.storeId, t.subjectType, t.subjectId, t.status)],
);

export const adCampaigns = pgTable(
  "ad_campaigns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    platform: text("platform").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull().default("active"),
    dailyBudgetMinor: bigint("daily_budget_minor", { mode: "number" }),
    currency: varchar("currency", { length: 3 }).notNull().default("INR"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ad_campaigns_store_idx").on(t.storeId)],
);

export const adMetrics = pgTable(
  "ad_metrics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    campaignId: uuid("campaign_id").notNull().references(() => adCampaigns.id, { onDelete: "cascade" }),
    metricDate: date("metric_date").notNull(),
    spendMinor: bigint("spend_minor", { mode: "number" }).notNull().default(0),
    impressions: bigint("impressions", { mode: "number" }).notNull().default(0),
    clicks: bigint("clicks", { mode: "number" }).notNull().default(0),
    conversions: bigint("conversions", { mode: "number" }).notNull().default(0),
    revenueMinor: bigint("revenue_minor", { mode: "number" }).notNull().default(0),
    source: text("source").notNull().default("manual"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ad_metrics_campaign_idx").on(t.campaignId, t.metricDate),
    uniqueIndex("ad_metrics_campaign_date_unique").on(t.campaignId, t.metricDate),
  ],
);

export const adRecommendations = pgTable(
  "ad_recommendations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    campaignId: uuid("campaign_id").references(() => adCampaigns.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    rationale: text("rationale").notNull(),
    suggestedAction: text("suggested_action").notNull(),
    status: text("status").notNull().default("draft"),
    aiJobId: uuid("ai_job_id").references(() => aiJobs.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ad_recommendations_campaign_idx").on(t.campaignId)],
);

export const storeLocales = pgTable(
  "store_locales",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    locale: varchar("locale", { length: 10 }).notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("store_locales_store_idx").on(t.storeId),
    uniqueIndex("store_locales_store_locale_idx").on(t.storeId, t.locale),
  ],
);

export const translations = pgTable(
  "translations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: uuid("subject_id").notNull(),
    field: text("field").notNull(),
    locale: varchar("locale", { length: 10 }).notNull(),
    sourceText: text("source_text").notNull(),
    translatedText: text("translated_text").notNull(),
    status: text("status").notNull().default("draft"),
    aiJobId: uuid("ai_job_id").references(() => aiJobs.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("translations_subject_idx").on(t.subjectType, t.subjectId, t.field, t.locale)],
);

export const sizeCharts = pgTable(
  "size_charts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    categoryId: uuid("category_id").references(() => collections.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    source: text("source").notNull().default("manual"),
    aiDraft: text("ai_draft"),
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("size_charts_store_idx").on(t.storeId),
    index("size_charts_category_idx").on(t.categoryId),
  ],
);

export const sizeChartRows = pgTable(
  "size_chart_rows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    chartId: uuid("chart_id").notNull().references(() => sizeCharts.id, { onDelete: "cascade" }),
    sizeLabel: text("size_label").notNull(),
    measurements: jsonb("measurements").notNull().default({}),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("size_chart_rows_chart_idx").on(t.chartId)],
);

export const productSizeCharts = pgTable(
  "product_size_charts",
  {
    productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
    chartId: uuid("chart_id").notNull().references(() => sizeCharts.id, { onDelete: "cascade" }),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.productId] })],
);

export const promotions = pgTable(
  "promotions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    code: text("code"),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("draft"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    priority: integer("priority").notNull().default(0),
    stackable: boolean("stackable").notNull().default(false),
    maxUses: integer("max_uses"),
    maxUsesPerCustomer: integer("max_uses_per_customer"),
    minSubtotalMinor: integer("min_subtotal_minor"),
    currency: char("currency", { length: 3 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("promotions_store_code_unique").on(t.storeId, t.code),
    index("promotions_store_idx").on(t.storeId, t.status, t.priority),
  ],
);

export const promotionRules = pgTable(
  "promotion_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    promotionId: uuid("promotion_id").notNull().references(() => promotions.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    targetId: uuid("target_id"),
    discountBps: integer("discount_bps"),
    discountMinor: integer("discount_minor"),
    buyQty: integer("buy_qty"),
    getQty: integer("get_qty"),
    getDiscountBps: integer("get_discount_bps"),
    bundlePriceMinor: integer("bundle_price_minor"),
  },
  (t) => [index("promotion_rules_promotion_idx").on(t.promotionId)],
);

export const promotionUsages = pgTable(
  "promotion_usages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    promotionId: uuid("promotion_id").notNull().references(() => promotions.id, { onDelete: "cascade" }),
    orderId: uuid("order_id").references(() => merchantOrders.id, { onDelete: "set null" }),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: "set null" }),
    usedAt: timestamp("used_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("promotion_usages_promotion_idx").on(t.promotionId),
    index("promotion_usages_customer_idx").on(t.promotionId, t.customerId),
  ],
);
