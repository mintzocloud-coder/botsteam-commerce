import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

test("scaffold: master plan and PRD are present as the acceptance contract", () => {
  assert.ok(existsSync(new URL("../docs/commerce/MASTER_PLAN_V2.md", import.meta.url)));
  assert.ok(existsSync(new URL("../docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md", import.meta.url)));
  const plan = readFileSync(new URL("../docs/commerce/MASTER_PLAN_V2.md", import.meta.url), "utf-8");
  assert.match(plan, /UNIVERSAL DROPSHIPPING SUPPLIER HUB/);
  assert.match(plan, /G0–G12|G0-G12/);
});

test("scaffold: money rules are stated in README (no spend without approval)", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf-8");
  assert.match(readme, /No spend, wallet funding, live purchases/);
  assert.match(readme, /No Shopify, WooCommerce, AutoDS/);
});
