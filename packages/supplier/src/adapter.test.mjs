import test from "node:test";
import assert from "node:assert/strict";
import {
  createSupplierAdapter,
  createGatedAdapter,
} from "./index.mjs";
import { runSupplierConformance, conformanceSummary } from "./conformance.mjs";

// No database here: the adapter contract is pure (in-memory test
// adapter). The capability matrix lives in commerce-core and is
// covered by supplier-capabilities.test.mjs; this file proves the
// thirteen-method contract, the idempotency rule, and the gate.

test("supplier adapter: the test adapter passes the full conformance suite", async () => {
  const adapter = await createSupplierAdapter("test");
  const checks = await runSupplierConformance(adapter);
  const summary = conformanceSummary(checks);
  assert.deepEqual(summary.failed, [], `failed checks: ${summary.failed.join(", ")}`);
  assert.equal(summary.total, 25);
  assert.equal(summary.passed, 25);
});

test("supplier adapter: the gate refuses unverified methods and passes verified ones", async () => {
  const adapter = await createSupplierAdapter("test");
  const gated = createGatedAdapter(adapter, async (capability) => {
    if (capability !== "health") {
      const error = new Error(`${capability} is unverified for this supplier`);
      error.code = "capability_not_verified";
      throw error;
    }
  });
  const checks = await runSupplierConformance(adapter, { gated });
  const summary = conformanceSummary(checks);
  assert.deepEqual(summary.failed, [], `failed checks: ${summary.failed.join(", ")}`);
  assert.equal(summary.total, 27);
  assert.equal(summary.passed, 27);
});

test("supplier adapter: cj builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("cj"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("cj", { accessToken: "test-token", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "cj");
  assert.equal(adapter.sandboxOnly, true);
});

test("supplier adapter: banggood builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("banggood"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("banggood", { accessToken: "test-token", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "banggood");
  assert.equal(adapter.sandboxOnly, true);
});

test("supplier adapter: aliexpress builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("aliexpress"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("aliexpress", {
    appKey: "test-key", appSecret: "test-secret", accessToken: "test-token",
    fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0,
  });
  assert.equal(adapter.providerCode, "aliexpress");
  assert.equal(adapter.contractOnlyOrder, true);
  assert.equal(adapter.sandboxOnly, false);
});

test("supplier adapter: printify builds with credentials + shopId and refuses without them (no sandbox)", async () => {
  await assert.rejects(
    createSupplierAdapter("printify"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  await assert.rejects(
    createSupplierAdapter("printify", { accessToken: "test-token" }),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("printify", { accessToken: "test-token", shopId: "5432", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0, catalogThrottleMs: 0 });
  assert.equal(adapter.providerCode, "printify");
  assert.equal(adapter.sandboxOnly, false); // Printify has NO sandbox — live orders are real, paid orders
});

test("supplier adapter: spocket builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("spocket"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("spocket", { apiKey: "test-api-key", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "spocket");
  assert.equal(adapter.sandboxOnly, false);
  assert.equal(adapter.contractOnly, true);
});

test("supplier adapter: doba builds with credentials + baseUrl and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("doba"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  await assert.rejects(
    createSupplierAdapter("doba", { accessToken: "test-token", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 }),
    (err) => err.code === "supplier_adapter_not_configured",
    "no baseUrl: Doba publishes none publicly, so the adapter cannot build without one",
  );
  const adapter = await createSupplierAdapter("doba", { accessToken: "test-token", baseUrl: "https://api.test.doba.example", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "doba");
  assert.equal(adapter.sandboxOnly, false);
  assert.equal(adapter.contractOnly, true);
  assert.equal(adapter.pathsUnverified, true);
});

test("supplier adapter: wholesale2b builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("wholesale2b"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("wholesale2b", { apiKey: "test-key", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "wholesale2b");
  // No sandbox is documented for Wholesale2B: createOrder is
  // CONTRACT_ONLY, not sandbox-only.
  assert.equal(adapter.sandboxOnly, false);
  assert.equal(adapter.contractOnly, true);
});

test("supplier adapter: buy2bee builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("buy2bee"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("buy2bee", { apiKey: "test-key", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "buy2bee");
  assert.equal(adapter.sandboxOnly, true);
});

test("supplier adapter: topdawg builds with credentials and refuses without them", async () => {
  await assert.rejects(
    createSupplierAdapter("topdawg"),
    (err) => err.code === "supplier_adapter_not_configured",
  );
  const adapter = await createSupplierAdapter("topdawg", { apiToken: "test-token", fetchImpl: async () => { throw new Error("no network in this test"); }, throttleMs: 0 });
  assert.equal(adapter.providerCode, "topdawg");
  assert.equal(adapter.sandboxOnly, true);
});

test("supplier adapter: known providers without an adapter are refused, unknown codes too", async () => {
  await assert.rejects(
    createSupplierAdapter("printful"),
    (err) => err.code === "supplier_adapter_not_built",
  );
  await assert.rejects(
    createSupplierAdapter("shopify"),
    (err) => err.code === "unknown_supplier_provider",
  );
});

test("supplier adapter: createOrder without an idempotency key is refused", async () => {
  const adapter = await createSupplierAdapter("test");
  await assert.rejects(
    adapter.createOrder({ lines: [{ providerVariantId: "TEST-TEE-001-S", quantity: 1 }], destinationCountry: "US" }),
    (err) => err.code === "supplier_idempotency_required",
  );
});
