// Scaffold check (P0): verifies the repo skeleton contracts that must hold
// before any commerce code lands. Fails closed; no fake passes.
import { readFileSync, existsSync } from "node:fs";

const required = [
  "README.md",
  "package.json",
  ".env.example",
  "docs/commerce/MASTER_PLAN_V2.md",
  "docs/commerce/IMPLEMENTATION_STATUS.md",
  "docs/commerce/DECISIONS.md",
  "docs/commerce/RISK_REGISTER.md",
  "docs/commerce/PROVIDER_GATES.md",
  "docs/commerce/TEST_EVIDENCE.md",
  "docs/commerce/BACKLOG.md",
  "docs/commerce/REUSE_MATRIX.md",
  "docs/commerce/CONTRIBUTING.md",
  "docs/commerce/DEPENDENCY_GRAPH.md",
  "docs/commerce/THREAT_MODEL.md",
  "packages/config/package.json",
  "packages/config/src/index.mjs",
  "packages/config/src/index.test.mjs",
  "packages/db/package.json",
  "packages/db/src/index.mjs",
  "packages/db/src/fixtures.mjs",
  "packages/db/src/index.test.mjs",
  "packages/db/README.md",
  "packages/commerce-core/package.json",
  "packages/commerce-core/src/index.mjs",
  "packages/commerce-core/src/schema.mjs",
  "packages/commerce-core/src/validation.mjs",
  "packages/commerce-core/src/index.test.mjs",
  "packages/commerce-core/migrations/0001_p1_01_org_store.sql",
  "packages/commerce-core/migrations/0002_p1_02_products.sql",
  "packages/commerce-core/migrations/0003_p1_03_checkout.sql",
  "packages/commerce-core/src/db-setup.mjs",
  "packages/commerce-core/src/products.test.mjs",
  "packages/commerce-core/src/checkout.test.mjs",
  "packages/commerce-core/migrations/0004_p1_04_orders.sql",
  "packages/commerce-core/src/orders.test.mjs",
  "packages/commerce-core/migrations/0005_p1_05_journal.sql",
  "packages/commerce-core/src/journal.test.mjs",
  "packages/commerce-core/migrations/0006_p1_06_ledger.sql",
  "packages/commerce-core/src/ledger.test.mjs",
  "packages/commerce-core/migrations/0007_p1_07_access.sql",
  "packages/commerce-core/src/access.test.mjs",
  "packages/commerce-core/migrations/0008_p1_08_policy.sql",
  "packages/commerce-core/src/policy.test.mjs",
  "packages/commerce-core/migrations/0009_p1_09_budget.sql",
  "packages/commerce-core/src/budget.test.mjs",
  "packages/commerce-core/migrations/0010_p1_10_vault.sql",
  "packages/commerce-core/src/vault.test.mjs",
  "packages/commerce-core/migrations/0011_p1_11_owner_sessions.sql",
  "packages/commerce-core/migrations/0012_p1_12_trace.sql",
  "packages/commerce-core/src/trace.mjs",
  "packages/commerce-core/src/trace.test.mjs",
  "packages/commerce-core/migrations/0013_p2_01_domains.sql",
  "packages/commerce-core/migrations/0014_p2_02_theme.sql",
  "packages/commerce-core/src/theme.test.mjs",
  "packages/commerce-core/src/vault.test.mjs",
  "apps/storefront/src/theme.mjs",
  "apps/storefront/src/theme.test.mjs",
  "apps/storefront/package.json",
  "apps/storefront/README.md",
  "apps/storefront/src/resolve.mjs",
  "apps/storefront/src/catalog.mjs",
  "apps/storefront/src/render.mjs",
  "apps/storefront/src/server.mjs",
  "apps/storefront/src/routing.test.mjs",
  "apps/storefront/src/render.test.mjs",
  "apps/storefront/src/listing.test.mjs",
  "apps/api/package.json",
  "apps/api/openapi.json",
  "apps/api/src/auth.mjs",
  "apps/api/src/schemas.mjs",
  "apps/api/src/router.mjs",
  "apps/api/src/server.mjs",
  "apps/api/src/sdk.mjs",
  "apps/api/src/index.mjs",
  "apps/api/src/api.test.mjs",
  "apps/api/README.md",
  "packages/commerce-core/src/policy.mjs",
  "packages/commerce-core/README.md",
  "docs/commerce/DEV_SETUP.md",
  "docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md",
];

const missing = required.filter((f) => !existsSync(new URL(`../${f}`, import.meta.url)));
if (missing.length > 0) {
  console.error("check FAILED — missing required files:", missing.join(", "));
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
if (pkg.name !== "botsteam-commerce" || pkg.private !== true) {
  console.error("check FAILED — package.json name/private mismatch");
  process.exit(1);
}
console.log("check OK — scaffold contracts hold (" + required.length + " required files present)");