import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "./index.mjs";

const minimal = {
  DATABASE_URL: "postgresql://commerce:secret@localhost:5432/commerce",
  NODE_ENV: "test",
};

test("config: minimal valid env parses with money OFF by default", () => {
  const c = loadConfig({ ...minimal });
  assert.equal(c.NODE_ENV, "test");
  assert.equal(c.GLOBAL_MONEY_ACTIONS_ENABLED, false);
  assert.equal(c.SUPPLIER_PURCHASES_ENABLED, false);
  assert.equal(c.SUPPLIER_SANDBOX_ONLY, true);
  assert.equal(c.PAYMENT_TEST_MODE, true);
  assert.equal(c.PAYMENT_PROVIDER, "none");
  assert.equal(c.AD_SPEND_ENABLED, false);
  assert.equal(c.SUPPLIER_DEFAULT_SPEND_CAP_MINOR, 0);
  assert.equal(c.STORE_LAUNCH_CAP, 0);
});

test("config: missing DATABASE_URL fails", () => {
  assert.throws(() => loadConfig({ NODE_ENV: "test" }), /DATABASE_URL/);
});

test("config: non-Postgres DATABASE_URL fails", () => {
  assert.throws(
    () => loadConfig({ ...minimal, DATABASE_URL: "mysql://u:p@h/db" }),
    /DATABASE_URL/,
  );
});

test("config: supplier purchases with zero cap fail closed", () => {
  assert.throws(
    () =>
      loadConfig({
        ...minimal,
        SUPPLIER_PURCHASES_ENABLED: "true",
        GLOBAL_MONEY_ACTIONS_ENABLED: "true",
        SUPPLIER_DEFAULT_SPEND_CAP_MINOR: "0",
      }),
    /SUPPLIER_DEFAULT_SPEND_CAP_MINOR/,
  );
});

test("config: supplier purchases without the global money switch fail closed", () => {
  assert.throws(
    () =>
      loadConfig({
        ...minimal,
        SUPPLIER_PURCHASES_ENABLED: "true",
        SUPPLIER_DEFAULT_SPEND_CAP_MINOR: "5000",
      }),
    /GLOBAL_MONEY_ACTIONS_ENABLED/,
  );
});

test("config: supplier purchases with cap + money switch pass", () => {
  const c = loadConfig({
    ...minimal,
    SUPPLIER_PURCHASES_ENABLED: "true",
    GLOBAL_MONEY_ACTIONS_ENABLED: "true",
    SUPPLIER_DEFAULT_SPEND_CAP_MINOR: "5000",
  });
  assert.equal(c.SUPPLIER_PURCHASES_ENABLED, true);
  assert.equal(c.SUPPLIER_DEFAULT_SPEND_CAP_MINOR, 5000);
});

test("config: ad spend without a daily cap fails closed", () => {
  assert.throws(
    () => loadConfig({ ...minimal, AD_SPEND_ENABLED: "true" }),
    /MAX_GLOBAL_AD_SPEND_DAILY_MINOR/,
  );
});

test("config: live payment mode without a provider fails", () => {
  assert.throws(
    () => loadConfig({ ...minimal, PAYMENT_TEST_MODE: "false" }),
    /PAYMENT_PROVIDER/,
  );
});

test("config: invalid origin URL fails; blank origin is treated as absent", () => {
  assert.throws(
    () => loadConfig({ ...minimal, PUBLIC_SITE_ORIGIN: "not-a-url" }),
    /PUBLIC_SITE_ORIGIN/,
  );
  const c = loadConfig({ ...minimal, PUBLIC_SITE_ORIGIN: "" });
  assert.equal(c.PUBLIC_SITE_ORIGIN, undefined);
});

test("config: error message never contains a secret value", () => {
  try {
    loadConfig({ DATABASE_URL: "mysql://u:supersecretvalue@h/db" });
    assert.fail("should have thrown");
  } catch (err) {
    assert.doesNotMatch(err.message, /supersecretvalue/);
    assert.match(err.message, /DATABASE_URL/);
  }
});
