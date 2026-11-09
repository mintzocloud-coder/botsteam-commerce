import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { createRevision, publishRevision } from "../../api/src/revisions.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";

// Real-Postgres + real-HTTP tests for P2-11 (site revisions +
// store flags). Test files run serially (root test script:
// --test-concurrency=1) because every file resets the same
// disposable database.

let ctx;
let storefront;
let port;
const HOST = "revisions.example.test";
let orgId;
let storeId;

const TOKENS = {
  colors: { background: "#ffffff", surface: "#f7f7f7", text: "#1a1a1a", muted: "#6b7280", primary: "#111827", accent: "#2563eb" },
  fonts: { body: "system-ui, sans-serif", heading: "Georgia, serif" },
  spacing: { radius: "8px", containerMaxWidth: 1200 },
};

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "revisions", "Revisions Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3) RETURNING id", [
      orgId,
      "revisions-brand",
      "Revisions Brand",
    ]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, 'INR') RETURNING id",
      [orgId, brand.id, "revisions-store", "Revisions Store"],
    );
    storeId = store.id;
    await c.query("INSERT INTO domains (store_id, hostname, is_primary, verified_at) VALUES ($1, $2, true, now())", [
      store.id,
      HOST,
    ]);
    await c.query("INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, 'Light', $3::jsonb, true)", [
      orgId,
      store.id,
      JSON.stringify(TOKENS),
    ]);
    const { rows: [about] } = await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'about', 'About v1', 'published') RETURNING id",
      [orgId, store.id],
    );
    await c.query(
      "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, 'text', 0, $3::jsonb)",
      [orgId, about.id, JSON.stringify({ type: "text", body: "Hello v1.", align: "left" })],
    );
    await c.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, 'contact', 'Contact', 'published')",
      [orgId, store.id],
    );
  });
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

function request({ method = "GET", path, body }) {
  const headers = { host: HOST };
  let payload;
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("p2-11: site_revisions + store_flags have the expected columns, forced RLS and the revision machine", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [["site_revisions", "store_flags"]],
  );
  assert.equal(rows.length, 2);
  const byTable = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
  assert.equal(byTable.site_revisions, "id,org_id,store_id,revision_number,status,snapshot,note,created_by,published_at,created_at,updated_at");
  assert.equal(byTable.store_flags, "id,org_id,store_id,key,enabled,created_at,updated_at");
  const { rows: sec } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [["site_revisions", "store_flags"]],
  );
  for (const row of sec) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
  const { rows: machine } = await ctx.app.query(
    "SELECT from_status, to_status FROM state_transitions WHERE entity = 'site_revisions' ORDER BY from_status NULLS FIRST, to_status",
  );
  assert.deepEqual(machine.map((m) => [m.from_status, m.to_status]), [
    [null, "draft"],
    ["draft", "archived"],
    ["draft", "published"],
    ["published", "superseded"],
  ]);
  const { rows: total } = await ctx.app.query("SELECT count(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "86 (P2-11) + 4 (P3-01 payment_intents authorized/captured) + 5 (0021 collections) + 5 (0022 announcements) + 6 (0023 promotions) + 5 (0024 posts) + 4 (0025 reviews) + 6 (0026 ai_jobs) + 5 (0026 ai_contents) + 2 (0027 invoices) + 5 (0028 size_charts) + 5 (0030 translations) + 5 (0031 competitor_reports) + 5 (0032 voice_assets) + 5 (0033 ad_recommendations) + 4 (0034 chargebacks) + 3 (0035 settlement_batches) + 11 (0036 supplier_capabilities) + 32 (0038 ai manager: 4 agents + 9 opportunities + 7 plans + 6 executions + 3 approvals + 4 alerts) + 5 (0040 ai_experiments) + 6 (0041 ai_workflows) + 7 (0042 ai_launch_flows) + 5 (0043 ai_simulations) + 16 (0044 excel import: 12 import_jobs + 4 import_job_rows) + 10 (0045 self-evaluation: 3 ai_predictions + 7 ai_rule_weights) + 18 (0046 qa: 13 ai_incidents + 5 ai_recoveries) + 5 (0047 truth: 5 ai_reconciliation_runs) = 353 + 8 (0049 multi-store part 2: 4 store_psp_configs + 4 store_policies) + 4 (0050 multi-store part 3: 4 store_marketing_budgets) + 29 (0051 B2B core: 5 companies + 4 price lists + 7 RFQs + 6 quotations + 7 POs) + 18 (0052 D2C extensions: 4 recommendations + 6 bundles + 5 subscriptions + 3 price rules) + 29 (0053 multi-vendor: 5 vendors + 5 vendor offers + 2 vendor commissions + 5 resellers + 5 affiliates + 2 affiliate orders + 5 gift orders) + 3 (0054 strategy engine: 3 strategy_evaluations) + 5 (0055 ux delight: 5 ux_product_videos) + 30 (0056 p1 growth: 30 machine rows across 7 p1 entities) + 28 (0057 p2 growth: 6 brand_checks + 6 supplier_quality + 5 profit_allocations + 4 lab_scenarios + 7 tenants) + 22 (0058 agentic commerce: 7 agent_sessions + 6 checkout_sessions + 4 delegated_tokens + 5 order_webhooks) + 22 (0059 ads hub: 6 provider_configs + 5 feeds + 3 tracking + 4 optimizations + 4 alerts) + 10 (0060 notifications: 4 notifications + 6 notification_providers) + 4 (0061 bi_profit_leaks) + 18 (0062 cx reliability: 8 supplier_disputes + 5 fraud_reviews + 5 dunning_attempts) + 17 (0063 cx experience: 5 loyalty_programs + 4 gift_cards + 5 size_exchanges + 3 creator_content) + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("p2-11: publishing a revision restores the snapshot on the live storefront", { skip: !hasDb && skipReason }, async () => {
  const rev = await asOrg(ctx.app, orgId, (c) => createRevision(c, orgId, storeId, { note: "v1" }));
  assert.equal(rev.revision_number, 1);
  assert.equal(rev.snapshot.pages.find((p) => p.slug === "about").title, "About v1");
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE pages SET title = 'About v2' WHERE store_id = $1 AND slug = 'about'", [storeId]);
  });
  const before = await request({ path: "/p/about" });
  assert.match(before.body, /<title>About v2 — Revisions Store<\/title>/);
  await asOrg(ctx.app, orgId, (c) => publishRevision(c, orgId, storeId, rev.id));
  const after = await request({ path: "/p/about" });
  assert.match(after.body, /<title>About v1 — Revisions Store<\/title>/);
  assert.match(after.body, /Hello v1\./);
});

test("p2-11: the contact_form flag hides the form on GET and 404s the POST; turning it back on restores it", { skip: !hasDb && skipReason }, async () => {
  const open = await request({ path: "/contact" });
  assert.equal(open.status, 200);
  assert.match(open.body, /<form method="post" action="\/contact">/);
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO store_flags (org_id, store_id, key, enabled) VALUES ($1, $2, 'contact-form', false)", [orgId, storeId]);
  });
  const off = await request({ path: "/contact" });
  assert.equal(off.status, 200);
  assert.match(off.body, /The contact form is currently unavailable/);
  assert.doesNotMatch(off.body, /<form method="post" action="\/contact">/);
  const postOff = await request({ method: "POST", path: "/contact", body: { name: "A", email: "a@example.test", message: "hi" } });
  assert.equal(postOff.status, 404);
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("UPDATE store_flags SET enabled = true WHERE store_id = $1 AND key = 'contact-form'", [storeId]);
  });
  const on = await request({ path: "/contact" });
  assert.match(on.body, /<form method="post" action="\/contact">/);
});
