import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";

// Real-HTTP tests for the AI Commerce Strategy Engine admin surface:
// evaluate a product, read the ranked models, grade, switch a model
// flag off.

process.env.CSRF_SECRET="b2b-test-secret-do-not-use-in-production"

let ctx;
let storefront;
let port;
const HOST = "strategy.example.test";
let orgId;
let ownerToken;
let storeId;
let variantAId;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asAdminPath = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "strategy-pages-org", "Strategy Pages Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'strategy-pages-brand', 'Strategy Pages Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, 'strategy-pages-store', 'Strategy Pages Store', 'USD', 'US') RETURNING id",
      [orgId, brand.id],
    );
    storeId = store.id;
    const { rows: [product] } = await c.query(
      "INSERT INTO products (store_id, brand_id, slug, name, status) VALUES ($1, $2, 'strategy-pages-a', 'Strategy Pages A', 'active') RETURNING id",
      [store.id, brand.id],
    );
    const { rows: [variant] } = await c.query(
      "INSERT INTO product_variants (product_id, sku, price_minor, currency, status) VALUES ($1, 'STRATEGY-PAGES-A', 1999, 'USD', 'active') RETURNING id",
      [product.id],
    );
    variantAId = variant.id;
    const { rows: [supplier] } = await c.query("INSERT INTO suppliers (org_id, name, adapter) VALUES ($1, 'Strategy Pages Supplier', 'test') RETURNING id", [orgId]);
    const { rows: [sp] } = await c.query("INSERT INTO supplier_products (supplier_id, supplier_sku, title) VALUES ($1, 'STRATEGY-PAGES-A-SUP', 'Strategy Pages Supply') RETURNING id", [supplier.id]);
    await c.query("INSERT INTO supplier_offers (variant_id, supplier_product_id, cost_minor, currency, is_primary) VALUES ($1, $2, 1000, 'USD', true)", [variant.id, sp.id]);
    await c.query("INSERT INTO inventory_records (org_id, variant_id, location_id, supplier_id, available_quantity, reserved_quantity) VALUES ($1, $2, 'default', $3, 100, 0)", [orgId, variant.id, supplier.id]);
    await c.query("INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, currency) VALUES ($1, $2, 'US', 499, 'USD')", [orgId, store.id]);
    await c.query("INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive) VALUES ($1, $2, 'US', 'US Sales Tax', 1000, false)", [orgId, store.id]);
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(ownerToken)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

test("strategy pages: evaluate + ranked models + grade + flag over admin routes", { skip: !hasDb && skipReason }, async () => {
  const page = await asAdminPath("/admin/strategy");
  assert.equal(page.status, 200);
  assert.match(page.body, /AI Commerce Strategy Engine/);

  const evaluated = await asAdminPath("/admin/strategy", "POST", { store_id: storeId, variant_sku: "STRATEGY-PAGES-A", country: "US" });
  assert.equal(evaluated.status, 303);
  assert.match(evaluated.location, /^\/admin\/strategy\/[0-9a-f-]{36}$/);
  const evaluationId = evaluated.location.split("/").pop();

  const detail = await asAdminPath(`/admin/strategy/${evaluationId}`);
  assert.equal(detail.status, 200);
  assert.match(detail.body, /Ranked models/);
  assert.match(detail.body, /D2C \(storefront\)/);

  // No selling model is set up for this store, so D2C wins on the
  // real inputs alone: 1999 - (1000 + 499 + 250 + 0) - CAC 0 = 250.
  const saved = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [e] } = await c.query("SELECT recommended_model, status, prediction_id FROM strategy_evaluations WHERE id = $1", [evaluationId]);
    const { rows: scores } = await c.query("SELECT model, applicable, expected_contribution_minor, rank FROM strategy_model_scores WHERE evaluation_id = $1", [evaluationId]);
    const { rows: [p] } = await c.query("SELECT rule, predicted_value FROM ai_predictions WHERE id = $1", [e.prediction_id]);
    return { e, scores, p };
  });
  assert.equal(saved.e.recommended_model, "d2c");
  assert.equal(saved.e.status, "computed");
  assert.equal(saved.scores.length, 8, "all eight models are scored");
  const d2c = saved.scores.find((s) => s.model === "d2c");
  assert.equal(d2c.applicable, true);
  assert.equal(Number(d2c.expected_contribution_minor), 250);
  assert.equal(d2c.rank, 1);
  const agent = saved.scores.find((s) => s.model === "agent");
  assert.equal(agent.applicable, false);
  assert.equal(saved.p.rule, "strategy_recommendation");
  assert.equal(saved.p.predicted_value.value, 250);

  // Grading with no orders since the evaluation grades nothing —
  // the route still redirects, and the evaluation stays computed.
  const graded = await asAdminPath(`/admin/strategy/${evaluationId}/grade`, "POST", {});
  assert.equal(graded.status, 303);
  const after = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [e] } = await c.query("SELECT status FROM strategy_evaluations WHERE id = $1", [evaluationId]);
    return e;
  });
  assert.equal(after.status, "computed");

  // Switch the affiliate model off for this store.
  const flagged = await asAdminPath("/admin/strategy/flags", "POST", { store_id: storeId, model: "affiliate", enabled: "false" });
  assert.equal(flagged.status, 303);
  const flag = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [f] } = await c.query("SELECT enabled FROM store_flags WHERE store_id = $1 AND key = 'selling-affiliate'", [storeId]);
    return f;
  });
  assert.equal(flag.enabled, false);
  const flaggedPage = await asAdminPath(`/admin/strategy?store=${storeId}`);
  assert.equal(flaggedPage.status, 200);
  assert.match(flaggedPage.body, /Affiliate/);
});
