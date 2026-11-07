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

test("scaffold: reuse matrix reconciles to 96 modules", () => {
  const matrix = readFileSync(new URL("../docs/commerce/REUSE_MATRIX.md", import.meta.url), "utf-8");
  assert.match(matrix, /\| \*\*REUSE\*\* \| 28 \|/);
  assert.match(matrix, /\| \*\*ADAPT\*\* \| 46 \|/);
  assert.match(matrix, /\| \*\*EXCLUDED\*\* \| 22 \|/);
  assert.match(matrix, /packages\/commerce.*legacy/i);
});

test("scaffold: contributing rules exist (branches, CI, ownership)", () => {
  assert.ok(existsSync(new URL("../docs/commerce/CONTRIBUTING.md", import.meta.url)));
  const c = readFileSync(new URL("../docs/commerce/CONTRIBUTING.md", import.meta.url), "utf-8");
  assert.match(c, /no direct pushes/i);
  assert.match(c, /42335276633/);
});
