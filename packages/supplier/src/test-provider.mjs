// @botsteam-commerce/supplier — deterministic test adapter.
//
// A fixed catalog, fixed stock, fixed freight quotes, fixed
// lifecycle — no network, no supplier account, no money. Every
// output is tagged [TEST] in its ref so a test order can never be
// mistaken for a real supplier order. The adapter is the
// conformance suite's reference implementation: a real adapter
// must behave the same way for the same inputs, differing only in
// where the data comes from.
//
// Idempotency: createOrder takes an idempotencyKey; a repeat call
// with the same key returns the SAME provider order — no second
// supplier order is ever created (§7.2 rule).

import {
  supplierAvailabilitySchema,
  supplierFreightQuoteSchema,
  supplierOrderResultSchema,
  supplierProductSchema,
  supplierVariantSchema,
} from "./index.mjs";

const CATALOG = [
  {
    product: { providerProductId: "TEST-TEE-001", title: "[TEST] Test T-Shirt", status: "active" },
    variants: [
      { providerVariantId: "TEST-TEE-001-S", providerProductId: "TEST-TEE-001", sku: "TEST-TEE-S", priceMinor: 1200, currency: "USD", stock: 10 },
      { providerVariantId: "TEST-TEE-001-M", providerProductId: "TEST-TEE-001", sku: "TEST-TEE-M", priceMinor: 1200, currency: "USD", stock: 5 },
      { providerVariantId: "TEST-TEE-001-L", providerProductId: "TEST-TEE-001", sku: "TEST-TEE-L", priceMinor: 1200, currency: "USD", stock: 0 },
    ],
  },
  {
    product: { providerProductId: "TEST-MUG-001", title: "[TEST] Test Mug", status: "active" },
    variants: [
      { providerVariantId: "TEST-MUG-001-ONE", providerProductId: "TEST-MUG-001", sku: "TEST-MUG-ONE", priceMinor: 800, currency: "USD", stock: 20 },
    ],
  },
];

const FREIGHT = {
  US: [
    { service: "standard", costMinor: 499, currency: "USD", days: 7 },
    { service: "express", costMinor: 1299, currency: "USD", days: 3 },
  ],
  default: [{ service: "standard", costMinor: 999, currency: "USD", days: 12 }],
};

export function createTestSupplierAdapter() {
  let orderSeq = 0;
  let paySeq = 0;
  let disputeSeq = 0;
  const orders = new Map(); // providerOrderId -> order
  const byIdempotency = new Map(); // idempotencyKey -> providerOrderId

  function findVariant(id) {
    for (const entry of CATALOG) {
      const variant = entry.variants.find((v) => v.providerVariantId === id);
      if (variant) return variant;
    }
    return null;
  }

  return {
    providerCode: "test",

    async health() {
      return { ok: true, provider: "test", latencyMs: 0 };
    },

    async searchProducts({ query }) {
      const q = String(query ?? "").toLowerCase();
      const products = CATALOG.map((e) => e.product).filter(
        (p) => q.length === 0 || p.title.toLowerCase().includes(q) || p.providerProductId.toLowerCase().includes(q),
      );
      return { products: products.map((p) => supplierProductSchema.parse(p)), total: products.length };
    },

    async getProduct({ providerProductId }) {
      const entry = CATALOG.find((e) => e.product.providerProductId === providerProductId);
      if (!entry) throw Object.assign(new Error(`no such test product: ${providerProductId}`), { code: "supplier_product_not_found" });
      return supplierProductSchema.parse(entry.product);
    },

    async getVariants({ providerProductId }) {
      const entry = CATALOG.find((e) => e.product.providerProductId === providerProductId);
      if (!entry) throw Object.assign(new Error(`no such test product: ${providerProductId}`), { code: "supplier_product_not_found" });
      return entry.variants.map((v) => supplierVariantSchema.parse(v));
    },

    async getAvailability({ variants, destinationCountry }) {
      return variants.map(({ providerVariantId }) => {
        const variant = findVariant(providerVariantId);
        if (!variant) throw Object.assign(new Error(`no such test variant: ${providerVariantId}`), { code: "supplier_variant_not_found" });
        return supplierAvailabilitySchema.parse({
          providerVariantId,
          inStock: variant.stock > 0,
          stock: variant.stock,
          shipsFrom: "TEST-WAREHOUSE",
        });
      });
    },

    async quoteFreight({ destinationCountry, lines }) {
      const quotes = FREIGHT[destinationCountry] ?? FREIGHT.default;
      return quotes.map((q) => supplierFreightQuoteSchema.parse(q));
    },

    async getBalance() {
      return { currency: "USD", availableMinor: 500000, heldMinor: 0 };
    },

    async createOrder({ idempotencyKey, lines, destinationCountry, currency = "USD" }) {
      if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
        throw Object.assign(new Error("createOrder needs an idempotencyKey"), { code: "supplier_idempotency_required" });
      }
      const existing = byIdempotency.get(idempotencyKey);
      if (existing) return supplierOrderResultSchema.parse(orders.get(existing));
      for (const line of lines ?? []) {
        const variant = findVariant(line.providerVariantId);
        if (!variant) throw Object.assign(new Error(`no such test variant: ${line.providerVariantId}`), { code: "supplier_variant_not_found" });
        if (variant.stock < line.quantity) {
          throw Object.assign(new Error(`test variant ${line.providerVariantId} has ${variant.stock} in stock, ${line.quantity} requested`), { code: "supplier_out_of_stock" });
        }
      }
      orderSeq += 1;
      const result = {
        providerOrderId: `TEST-ORD-${String(orderSeq).padStart(4, "0")}`,
        externalNumber: `TEST-EXT-${String(orderSeq).padStart(4, "0")}`,
        effect: "created",
        status: "confirmed",
      };
      orders.set(result.providerOrderId, supplierOrderResultSchema.parse(result));
      byIdempotency.set(idempotencyKey, result.providerOrderId);
      return supplierOrderResultSchema.parse(result);
    },

    async payOrder({ providerOrderId, amountMinor, currency = "USD" }) {
      const order = orders.get(providerOrderId);
      if (!order) throw Object.assign(new Error(`no such test order: ${providerOrderId}`), { code: "supplier_order_not_found" });
      paySeq += 1;
      return { paid: true, paymentReference: `TEST-PAY-${String(paySeq).padStart(4, "0")}`, providerOrderId, amountMinor, currency };
    },

    async getOrderStatus({ providerOrderId }) {
      const order = orders.get(providerOrderId);
      if (!order) throw Object.assign(new Error(`no such test order: ${providerOrderId}`), { code: "supplier_order_not_found" });
      return { providerOrderId, status: order.status };
    },

    async getTracking({ providerOrderId }) {
      const order = orders.get(providerOrderId);
      if (!order) throw Object.assign(new Error(`no such test order: ${providerOrderId}`), { code: "supplier_order_not_found" });
      return order.status === "confirmed"
        ? [{ event: "label_created", at: new Date().toISOString(), providerOrderId }]
        : [];
    },

    async cancelOrder({ providerOrderId }) {
      const order = orders.get(providerOrderId);
      if (!order) throw Object.assign(new Error(`no such test order: ${providerOrderId}`), { code: "supplier_order_not_found" });
      if (order.status === "cancelled") return { providerOrderId, status: "cancelled", alreadyCancelled: true };
      order.status = "cancelled";
      orders.set(providerOrderId, order);
      return { providerOrderId, status: "cancelled", alreadyCancelled: false };
    },

    async openDispute({ providerOrderId, reason }) {
      const order = orders.get(providerOrderId);
      if (!order) throw Object.assign(new Error(`no such test order: ${providerOrderId}`), { code: "supplier_order_not_found" });
      disputeSeq += 1;
      return { disputeId: `TEST-DSP-${String(disputeSeq).padStart(4, "0")}`, providerOrderId, status: "opened", reason: reason ?? "not specified" };
    },
  };
}
