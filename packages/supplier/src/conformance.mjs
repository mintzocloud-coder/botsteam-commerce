// @botsteam-commerce/supplier — conformance suite.
//
// Runs the thirteen-method contract against any adapter and
// returns one check per behaviour: { check, ok, detail }. A real
// adapter passes the same checks against its sandbox; the only
// difference is where the data comes from. The suite never asserts
// a live supplier, a real order, or real money — the test adapter
// is the reference, and a real adapter's sandbox run is the same
// suite with the same checks.
//
// The gate checks run against a gated adapter: a capability the
// gate refuses must refuse the call with
// `capability_not_verified`, and a capability it allows must pass
// through.

import { assertAdapterShape, METHOD_CAPABILITY, SUPPLIER_METHODS } from "./index.mjs";

export async function runSupplierConformance(adapter, { gated = null } = {}) {
  const checks = [];
  const check = async (name, fn) => {
    checks.push(await fn().then(
      (detail) => ({ check: name, ok: true, detail }),
      (error) => ({ check: name, ok: false, detail: error.code ? `${error.code}: ${error.message}` : String(error) }),
    ));
  };
  const run = async () => {
    assertAdapterShape(adapter);
    const has = (name) => typeof adapter[name] === "function";
    for (const method of SUPPLIER_METHODS) {
      await check(`adapter exposes ${method}`, async () => has(method));
    }
    await check("health reports ok", async () => {
      const health = await adapter.health({});
      if (!health.ok) throw new Error("health.ok is false");
      return health.provider;
    });
    await check("search finds the test tee", async () => {
      const page = await adapter.searchProducts({ query: "t-shirt" });
      if (page.total !== 1 || page.products[0].providerProductId !== "TEST-TEE-001") throw new Error(`expected the test tee, got ${page.total}`);
      return page.products[0].title;
    });
    await check("getProduct returns the test mug", async () => {
      const product = await adapter.getProduct({ providerProductId: "TEST-MUG-001" });
      if (product.title !== "[TEST] Test Mug") throw new Error(`unexpected title: ${product.title}`);
      return product.providerProductId;
    });
    await check("getVariants lists 3 tee variants", async () => {
      const variants = await adapter.getVariants({ providerProductId: "TEST-TEE-001" });
      if (variants.length !== 3) throw new Error(`expected 3 variants, got ${variants.length}`);
      return variants.map((v) => v.sku).join(",");
    });
    await check("getAvailability reports the large tee out of stock", async () => {
      const [result] = await adapter.getAvailability({ variants: [{ providerVariantId: "TEST-TEE-001-L" }], destinationCountry: "US" });
      if (result.inStock || result.stock !== 0) throw new Error("the large tee must be out of stock");
      return "out of stock";
    });
    await check("quoteFreight returns US standard + express", async () => {
      const quotes = await adapter.quoteFreight({ destinationCountry: "US", lines: [{ providerVariantId: "TEST-TEE-001-S", quantity: 1 }] });
      if (quotes.length !== 2 || quotes[0].service !== "standard") throw new Error(`expected standard + express, got ${quotes.map((q) => q.service).join(",")}`);
      return quotes.map((q) => q.service).join(",");
    });
    await check("getBalance reports the test wallet", async () => {
      const balance = await adapter.getBalance({});
      if (balance.currency !== "USD" || balance.availableMinor !== 500000) throw new Error("unexpected test balance");
      return balance.availableMinor;
    });
    await check("createOrder is idempotent on the idempotency key", async () => {
      const input = { idempotencyKey: "conformance-001", lines: [{ providerVariantId: "TEST-TEE-001-S", quantity: 1 }], destinationCountry: "US", currency: "USD" };
      const first = await adapter.createOrder(input);
      const second = await adapter.createOrder(input);
      if (first.providerOrderId !== second.providerOrderId) throw new Error("the same key created two orders");
      if (first.effect !== "created") throw new Error(`expected effect created, got ${first.effect}`);
      return first.providerOrderId;
    });
    await check("createOrder refuses an out-of-stock line", async () => {
      try {
        await adapter.createOrder({ idempotencyKey: "conformance-002", lines: [{ providerVariantId: "TEST-TEE-001-L", quantity: 1 }], destinationCountry: "US" });
      } catch (err) {
        if (err.code !== "supplier_out_of_stock") throw err;
        return "refused";
      }
      throw new Error("the out-of-stock order was accepted");
    });
    await check("payOrder returns a payment reference", async () => {
      const order = await adapter.createOrder({ idempotencyKey: "conformance-003", lines: [{ providerVariantId: "TEST-MUG-001-ONE", quantity: 1 }], destinationCountry: "US" });
      const payment = await adapter.payOrder({ providerOrderId: order.providerOrderId, amountMinor: 800, currency: "USD" });
      if (!payment.paid || !payment.paymentReference.startsWith("TEST-PAY-")) throw new Error("no payment reference");
      return payment.paymentReference;
    });
    await check("getOrderStatus + getTracking + cancelOrder walk", async () => {
      const order = await adapter.createOrder({ idempotencyKey: "conformance-004", lines: [{ providerVariantId: "TEST-MUG-001-ONE", quantity: 1 }], destinationCountry: "US" });
      const status = await adapter.getOrderStatus({ providerOrderId: order.providerOrderId });
      if (status.status !== "confirmed") throw new Error(`expected confirmed, got ${status.status}`);
      const tracking = await adapter.getTracking({ providerOrderId: order.providerOrderId });
      if (tracking.length !== 1 || tracking[0].event !== "label_created") throw new Error("expected one label_created event");
      const cancelled = await adapter.cancelOrder({ providerOrderId: order.providerOrderId });
      if (cancelled.status !== "cancelled") throw new Error("cancel did not cancel");
      return order.providerOrderId;
    });
    await check("openDispute opens a dispute", async () => {
      const order = await adapter.createOrder({ idempotencyKey: "conformance-005", lines: [{ providerVariantId: "TEST-MUG-001-ONE", quantity: 1 }], destinationCountry: "US" });
      const dispute = await adapter.openDispute({ providerOrderId: order.providerOrderId, reason: "damaged in transit" });
      if (dispute.status !== "opened") throw new Error(`expected opened, got ${dispute.status}`);
      return dispute.disputeId;
    });
    if (gated) {
      await check("the gate refuses an unverified capability", async () => {
        try {
          await gated.createOrder({ idempotencyKey: "conformance-gate", lines: [{ providerVariantId: "TEST-TEE-001-S", quantity: 1 }], destinationCountry: "US" });
        } catch (err) {
          if (err.code !== "capability_not_verified") throw err;
          return "refused";
        }
        throw new Error("the gate let an unverified createOrder through");
      });
      await check("the gate passes a verified capability", async () => {
        const health = await gated.health({});
        if (!health.ok) throw new Error("the gate blocked a verified health check");
        return "passed through";
      });
    }
  };
  await run();
  return checks;
}

export function conformanceSummary(checks) {
  const failed = checks.filter((c) => !c.ok);
  return { total: checks.length, passed: checks.length - failed.length, failed: failed.map((c) => c.check) };
}
