// @botsteam-commerce/commerce-core — API keys / scopes / rate limits tests.
//
// Wave 0064. Migration 0064 creates api_keys + api_key_usage_daily
// (RLS enabled — api_keys deliberately NOT forced so the
// resolve_api_key() SECURITY DEFINER function can read it before
// the org is known; org_isolation policy still present; 47 new
// machine rows, state total 841).
//   TEST_DATABASE_URL=postgres://commerce_test:commerce_test@localhost:5432/commerce_test_0064_apikeys \
//     node --test --test-concurrency=1 src/api-keys.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  issueApiKey, verifyApiKey, revokeApiKey, listApiKeys, getApiKey,
  requireApiScope, checkApiKeyRateLimit, recordApiKeyCall, resetApiKeyRateLimitState,
  hashApiKey, utcToday,
} from "./api-keys.mjs";

let setupCtx;
test.before(async () => { setupCtx = await setupTestDb(); });
test.after(async () => { await teardownTestDb(setupCtx); });
test.beforeEach(() => { resetApiKeyRateLimitState(); });

async function seedOrg(orgId, slug) {
  await asOrg(setupCtx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  });
}

async function seedTenant(orgId, slug, maxApiCallsDay) {
  await seedOrg(orgId, slug);
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [tenant] } = await c.query(
      "INSERT INTO p2_tenants (org_id, slug, plan, status) VALUES ($1, $2, 'starter', 'active') RETURNING id",
      [orgId, `${slug}-tenant`],
    );
    await c.query(
      "INSERT INTO p2_tenant_limits (org_id, tenant_id, max_stores, max_products, max_orders_month, max_api_calls_day) VALUES ($1, $2, 1, 10, 10, $3)",
      [orgId, tenant.id, maxApiCallsDay],
    );
  });
}

async function issue(orgId, overrides = {}) {
  return asOrg(setupCtx.app, orgId, async (c) => {
    return issueApiKey(c, orgId, { name: "test key", scopes: ["products.read"], ...overrides });
  });
}

test("api keys drift: 2 tables, RLS enabled (api_keys deliberately NOT forced — resolve_api_key), 2 machine rows, state total 841", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows } = await c.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'api_key%' ORDER BY table_name",
    );
    assert.deepEqual(rows.map((r) => r.table_name), ["api_key_usage_daily", "api_keys"]);
    // api_key_usage_daily is FORCED; api_keys is ENABLED but NOT
    // forced by design (migration 0064 integration fix): the
    // resolve_api_key() SECURITY DEFINER function must read the
    // table before the org is known, which only works because the
    // table owner bypasses non-forced RLS — same design as
    // owner_sessions in 0011. The API connects as commerce_app,
    // never the owner, so isolation still holds for app traffic.
    const { rows: [forced] } = await c.query("SELECT count(*)::int AS n FROM pg_class WHERE relname = 'api_key_usage_daily' AND relforcerowsecurity = true");
    assert.equal(forced.n, 1, "api_key_usage_daily is RLS FORCED");
    const { rows: [keys] } = await c.query("SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE relname = 'api_keys'");
    assert.equal(keys.enabled, true, "api_keys has RLS enabled");
    assert.equal(keys.forced, false, "api_keys is deliberately NOT forced (resolve_api_key needs the owner bypass)");
    const { rows: [policies] } = await c.query("SELECT count(*)::int AS n FROM pg_policies WHERE tablename = 'api_keys' AND policyname = 'org_isolation'");
    assert.equal(policies.n, 1, "api_keys still carries the org_isolation policy");
    const { rows: machine } = await c.query("SELECT entity, count(*)::int AS n FROM state_transitions WHERE entity = 'api_keys' GROUP BY entity");
    assert.deepEqual(Object.fromEntries(machine.map((r) => [r.entity, r.n])), { api_keys: 2 });
    const { rows: [state] } = await c.query("SELECT count(*)::int AS n FROM state_transitions");
    assert.equal(state.n, 841, "541 + 47 (0064 advanced modules: 3 pim_attribute_sets + 4 pim_enrichments + 3 pim_bulk_edits + 5 merch_rules + 7 saas_subscriptions + 7 saas_invoices + 5 saas_kyc_cases + 2 api_keys + 5 merchant_signups + 3 partner_sessions + 3 app_listings) + 40 (0065 bi wave 2: 4 bi_kpi_breaches + 7 bi_lifecycle_stages + 5 bi_lifecycle_actions + 7 bi_incubator_ideas + 6 bi_price_experiments + 7 bi_portfolio_budgets + 4 bi_return_recommendations) + 44 (0066: 4 slo_breaches + 4 drills + 4 cdn_invalidations + 5 mfa + 3 rate_blocks + 5 dsar + 7 consent + 3 retention_runs + 5 a11y + 4 dlq) + 63 (0067: 4 b2b2c_channels + 5 b2b2c_orders + 6 preorder_reservations + 4 digital_deliveries + 4 curated_boxes + 5 live_events + 6 distributor_accounts + 3 b2b_proforma_invoices + 6 b2b_contracts + 6 b2b_collections + 8 b2b_edi_documents + 6 substitute_proposals) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
  });
});

test("issue: raw key shown once, only the hash is stored, prefix is the first 8 chars", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-issue");
  const issued = await issue(orgId, { scopes: ["products.read", "orders.*"], maxRequestsPerMinute: 120, createdBy: "owner-1" });
  assert.match(issued.rawKey, /^sk_[0-9a-f]{32}$/, "raw key is sk_ + 32 hex chars");
  assert.equal(issued.key_prefix, issued.rawKey.slice(0, 8), "prefix is the first 8 chars of the raw key");
  assert.equal(issued.status, "active", "a new key is active");
  assert.equal(issued.max_requests_per_minute, 120, "the per-minute limit is stored");
  assert.ok(!("key_hash" in issued), "the hash is never returned");
  for (const [field, value] of Object.entries(issued)) {
    if (field === "rawKey") continue;
    assert.ok(!String(JSON.stringify(value)).includes(issued.rawKey), `the raw key never appears in ${field}`);
  }
  await asOrg(setupCtx.app, orgId, async (c) => {
    const { rows: [stored] } = await c.query("SELECT key_hash, key_prefix, scopes FROM api_keys WHERE id = $1", [issued.id]);
    assert.equal(stored.key_hash, createHash("sha256").update(issued.rawKey).digest("hex"), "only the sha256 hash is stored");
    assert.equal(stored.key_hash, hashApiKey(issued.rawKey), "the exported hash helper agrees");
    assert.notEqual(stored.key_hash, issued.rawKey, "the raw value is not in the row");
    assert.equal(stored.key_prefix, issued.rawKey.slice(0, 8), "the stored prefix matches");
    assert.deepEqual(stored.scopes, ["products.read", "orders.*"], "scopes round-trip");
  });
});

test("issue: bad scopes are refused, wildcard scopes are allowed", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-scopes");
  for (const bad of ["products", "Products.read", "products.read.extra", "", "products. read", ".read"]) {
    await asOrg(setupCtx.app, orgId, async (c) => {
      await assert.rejects(
        issueApiKey(c, orgId, { name: "bad", scopes: [bad] }),
        (err) => err.code === "api_key_bad_scope",
        `scope ${JSON.stringify(bad)} must be refused`,
      );
    });
  }
  const ok = await issue(orgId, { scopes: ["products.*"] });
  assert.deepEqual(ok.scopes, ["products.*"], "the <resource>.* wildcard is a valid scope");
});

test("issue: null per-minute limit means the plan default", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-default-limit");
  const issued = await issue(orgId, { maxRequestsPerMinute: null });
  assert.equal(issued.max_requests_per_minute, null, "NULL is stored, not a guessed number");
});

test("verify: unknown / revoked / expired are distinct; success touches last_used_at", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-verify");
  await asOrg(setupCtx.app, orgId, async (c) => {
    await assert.rejects(
      verifyApiKey(c, "sk_00000000000000000000000000000000"),
      (err) => err.code === "api_key_unknown",
      "an unknown key is api_key_unknown",
    );
    await assert.rejects(
      verifyApiKey(c, "not-a-key"),
      (err) => err.code === "api_key_unknown",
      "a non-sk_ token is api_key_unknown",
    );
  });
  const good = await issue(orgId, { scopes: ["products.read"], maxRequestsPerMinute: 30 });
  const expired = await issue(orgId, { scopes: ["products.read"], expiresAt: new Date(Date.now() - 1000) });
  const revoked = await issue(orgId, { scopes: ["products.read"] });
  await asOrg(setupCtx.app, orgId, async (c) => {
    await revokeApiKey(c, orgId, revoked.id);
    await assert.rejects(
      verifyApiKey(c, revoked.rawKey),
      (err) => err.code === "api_key_revoked",
      "a revoked key is api_key_revoked",
    );
    await assert.rejects(
      verifyApiKey(c, expired.rawKey),
      (err) => err.code === "api_key_expired",
      "an expired key is api_key_expired",
    );
    const before = await c.query("SELECT last_used_at FROM api_keys WHERE id = $1", [good.id]);
    assert.equal(before.rows[0].last_used_at, null, "last_used_at starts null");
    const verified = await verifyApiKey(c, good.rawKey);
    assert.deepEqual(
      { orgId: verified.orgId, keyId: verified.keyId, scopes: verified.scopes, maxRequestsPerMinute: verified.maxRequestsPerMinute },
      { orgId, keyId: good.id, scopes: ["products.read"], maxRequestsPerMinute: 30 },
      "verification returns the org, key, scopes and limit",
    );
    const after = await c.query("SELECT last_used_at FROM api_keys WHERE id = $1", [good.id]);
    assert.ok(after.rows[0].last_used_at !== null, "a successful verify touches last_used_at");
  });
});

test("verify without org context reads as unknown (RLS FORCED — live resolution needs the follow-up resolver migration)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-no-org");
  const issued = await issue(orgId, {});
  // asOrg with a null org sets no app.org_id: the FORCED policy
  // hides every api_keys row, so the key reads as unknown. This is
  // the documented limitation, not a bug in verifyApiKey — the API
  // cannot resolve a Bearer sk_... before it knows the org until a
  // superuser-owned SECURITY DEFINER resolver exists (migration).
  await asOrg(setupCtx.app, null, async (c) => {
    await assert.rejects(
      verifyApiKey(c, issued.rawKey),
      (err) => err.code === "api_key_unknown",
      "org-less lookup finds no key",
    );
  });
});

test("revoke: active -> revoked; twice is an illegal transition; unknown key is not found", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-revoke");
  const issued = await issue(orgId, {});
  await asOrg(setupCtx.app, orgId, async (c) => {
    const revoked = await revokeApiKey(c, orgId, issued.id);
    assert.equal(revoked.status, "revoked", "revoke moves active -> revoked");
    assert.ok(!("key_hash" in revoked), "revoke never returns the hash");
    await assert.rejects(
      revokeApiKey(c, orgId, issued.id),
      (err) => err.code === "invalid_transition",
      "revoking a revoked key is an illegal transition",
    );
    await assert.rejects(
      revokeApiKey(c, orgId, randomUUID()),
      (err) => err.code === "api_key_not_found",
      "an unknown key id is api_key_not_found",
    );
  });
});

test("list/get: never return the hash; keys are org-isolated", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await seedOrg(orgA, "apikey-list-a");
  await seedOrg(orgB, "apikey-list-b");
  const keyA = await issue(orgA, { name: "a-key" });
  await issue(orgB, { name: "b-key" });
  await asOrg(setupCtx.app, orgA, async (c) => {
    const listed = await listApiKeys(c, orgA);
    assert.equal(listed.length, 1, "org A lists only its own key");
    assert.equal(listed[0].name, "a-key", "the listed key is org A's");
    assert.ok(!("key_hash" in listed[0]), "list never returns the hash");
    const got = await getApiKey(c, orgA, keyA.id);
    assert.equal(got.id, keyA.id, "get returns the key");
    assert.ok(!("key_hash" in got), "get never returns the hash");
  });
  await asOrg(setupCtx.app, orgB, async (c) => {
    await assert.rejects(
      getApiKey(c, orgB, keyA.id),
      (err) => err.code === "api_key_not_found",
      "org B cannot get org A's key",
    );
  });
});

test("requireApiScope: owner passes everything; exact and wildcard pass; missing fails", { skip: !hasDb && skipReason }, async () => {
  assert.equal(requireApiScope({ kind: "owner", orgId: "o1" }, "products.read"), true, "owners pass everything");
  assert.equal(requireApiScope({ kind: "api_key", scopes: ["products.read"] }, "products.read"), true, "the exact scope passes");
  assert.equal(requireApiScope({ kind: "api_key", scopes: ["products.*"] }, "products.read"), true, "the resource wildcard passes");
  assert.equal(requireApiScope({ kind: "api_key", scopes: ["products.*"] }, "products.write"), true, "the wildcard covers other actions on the same resource");
  for (const auth of [
    { kind: "api_key", scopes: ["orders.read"] },
    { kind: "api_key", scopes: ["orders.*"] },
    { kind: "api_key", scopes: [] },
    { kind: "customer", customerId: "c1" },
    null,
  ]) {
    assert.throws(
      () => requireApiScope(auth, "products.read"),
      (err) => err.code === "api_key_scope_missing",
      `${JSON.stringify(auth)} must not pass products.read`,
    );
  }
});

test("daily cap: a tenant cap is enforced by name; a non-tenant skips it", { skip: !hasDb && skipReason }, async () => {
  const tenantOrg = randomUUID();
  await seedTenant(tenantOrg, "apikey-cap", 3);
  const key = await issue(tenantOrg, { maxRequestsPerMinute: 1000 });
  const today = utcToday();
  await asOrg(setupCtx.app, tenantOrg, async (c) => {
    const before = await checkApiKeyRateLimit(c, tenantOrg, { keyId: key.id, maxRequestsPerMinute: 1000, date: today });
    assert.equal(before.allowed, true, "under the cap is allowed");
    assert.equal(before.dailyCap, 3, "the cap comes from p2_tenant_limits");
    assert.equal(before.callsToday, 0, "no calls yet today");
    await recordApiKeyCall(c, tenantOrg, { keyId: key.id, date: today });
    await recordApiKeyCall(c, tenantOrg, { keyId: key.id, date: today });
    const mid = await checkApiKeyRateLimit(c, tenantOrg, { keyId: key.id, maxRequestsPerMinute: 1000, date: today });
    assert.equal(mid.callsToday, 2, "two recorded calls today");
    await recordApiKeyCall(c, tenantOrg, { keyId: key.id, date: today });
    await assert.rejects(
      checkApiKeyRateLimit(c, tenantOrg, { keyId: key.id, maxRequestsPerMinute: 1000, date: today }),
      (err) => err.code === "api_key_daily_cap_exceeded" && Number.isInteger(err.retryAfterSeconds) && err.retryAfterSeconds >= 1 && err.retryAfterSeconds <= 86400,
      "at the cap the daily check throws with a Retry-After to next UTC midnight",
    );
  });
  const plainOrg = randomUUID();
  await seedOrg(plainOrg, "apikey-nocap");
  const plainKey = await issue(plainOrg, { maxRequestsPerMinute: 1000 });
  await asOrg(setupCtx.app, plainOrg, async (c) => {
    for (let i = 0; i < 5; i++) await recordApiKeyCall(c, plainOrg, { keyId: plainKey.id, date: today });
    const checked = await checkApiKeyRateLimit(c, plainOrg, { keyId: plainKey.id, maxRequestsPerMinute: 1000, date: today });
    assert.equal(checked.allowed, true, "a non-tenant is not daily-capped");
    assert.equal(checked.dailyCap, null, "no tenant row means no daily cap");
  });
});

test("per-minute guard: a key limit of 2 trips on the third completed call; the default is 60", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-minute");
  const key = await issue(orgId, { maxRequestsPerMinute: 2 });
  const today = utcToday();
  await asOrg(setupCtx.app, orgId, async (c) => {
    await checkApiKeyRateLimit(c, orgId, { keyId: key.id, maxRequestsPerMinute: 2, date: today });
    await recordApiKeyCall(c, orgId, { keyId: key.id, date: today });
    await recordApiKeyCall(c, orgId, { keyId: key.id, date: today });
    await assert.rejects(
      checkApiKeyRateLimit(c, orgId, { keyId: key.id, maxRequestsPerMinute: 2, date: today }),
      (err) => err.code === "api_key_rate_limited" && Number.isInteger(err.retryAfterSeconds) && err.retryAfterSeconds >= 1 && err.retryAfterSeconds <= 60,
      "the third call in the minute is rate-limited with a Retry-After within the minute",
    );
  });
  // Default (NULL limit): 60 completed calls pass, the 61st trips.
  const defaultKey = await issue(orgId, { maxRequestsPerMinute: null });
  await asOrg(setupCtx.app, orgId, async (c) => {
    for (let i = 0; i < 60; i++) await recordApiKeyCall(c, orgId, { keyId: defaultKey.id, date: today });
    await assert.rejects(
      checkApiKeyRateLimit(c, orgId, { keyId: defaultKey.id, maxRequestsPerMinute: null, date: today }),
      (err) => err.code === "api_key_rate_limited",
      "the 61st call in a minute trips the 60/min default",
    );
  });
});

test("recordApiKeyCall: upserts the daily row per key per day", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "apikey-record");
  const key = await issue(orgId, {});
  const other = await issue(orgId, {});
  await asOrg(setupCtx.app, orgId, async (c) => {
    const first = await recordApiKeyCall(c, orgId, { keyId: key.id, date: "2026-11-08" });
    assert.equal(first.calls, 1, "the first call creates the row at 1");
    assert.equal(first.usage_date, "2026-11-08", "the bucket day is returned as text");
    const second = await recordApiKeyCall(c, orgId, { keyId: key.id, date: "2026-11-08" });
    assert.equal(second.calls, 2, "the second call increments the same row");
    assert.equal(second.id, first.id, "the upsert keeps one row per key per day");
    const otherDay = await recordApiKeyCall(c, orgId, { keyId: key.id, date: "2026-11-09" });
    assert.equal(otherDay.calls, 1, "another day is a separate row");
    const otherKey = await recordApiKeyCall(c, orgId, { keyId: other.id, date: "2026-11-08" });
    assert.equal(otherKey.calls, 1, "another key is a separate row");
    const { rows } = await c.query("SELECT count(*)::int AS n FROM api_key_usage_daily WHERE org_id = $1", [orgId]);
    assert.equal(rows[0].n, 3, "three rows: key/day, key/next-day, other-key/day");
    const { rows: [saas] } = await c.query("SELECT count(*)::int AS n FROM saas_usage_daily WHERE org_id = $1", [orgId]);
    assert.equal(saas.n, 0, "recordApiKeyCall never writes saas_usage_daily");
  });
});
