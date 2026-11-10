import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";
import {
  recordConnectorStatus,
  getConnectorStatus,
  listConnectorStatuses,
  verifyConnectors,
  CONNECTOR_PROVIDERS,
  CONNECTOR_CAPABILITIES,
  MARKETPLACE_CONNECTOR_MATRIX,
} from "./marketplace-connectors.mjs";

// Real-Postgres tests for Wave 0067 (Builder C) marketplace
// connector verification: status recording (upsert, evidence
// mandatory), the §18 research matrix, and RLS isolation.
// Nothing here is 'connected' or 'verified' — no live call was
// made for any candidate.

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function runAsOrg(orgId, fn) {
  return asOrg(ctx.app, orgId, fn);
}

async function seedOrg(orgId, slug) {
  await runAsOrg(orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [orgId, `${slug}-org`, `${slug} Org`]);
  });
}

test("marketplace-connectors: state total is 841", { skip: !hasDb && skipReason }, async () => {
  const { rows: total } = await ctx.owner.query("SELECT COUNT(*)::int AS n FROM state_transitions");
  assert.equal(total[0].n, 841, "672 + 63 (0067) + 17 (0068 voice: 13 voice_sessions + 4 voice_suggestions) + 3 (0069 llm brain: 3 brain_cycles) + 3 (0071 owner_conversations) + 13 (0072 whatsapp) + 35 (0073 supplier fallbacks) + 19 (0074: 1 fulfillments + 5 shipment_carriers + 13 shipment_ndr_cases)  + 16 (0075: 5 telegram_bots + 3 telegram_chats + 5 telegram_monitored_channels + 3 telegram_listings) = 841");
});

test("marketplace-connectors: record / upsert / get / list, evidence mandatory", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "mc1");
  const row = await runAsOrg(orgId, async (c) => recordConnectorStatus(c, orgId, "Printful", "listing", "planned", "Public REST API v2; needs account + token; no sandbox."));
  assert.equal(row.provider, "Printful");
  assert.equal(row.capability, "listing");
  assert.equal(row.status, "planned");
  assert.ok(row.checked_at);

  // Upsert refreshes the same row instead of duplicating.
  const refreshed = await runAsOrg(orgId, async (c) => recordConnectorStatus(c, orgId, "Printful", "listing", "planned", "Re-checked: still needs account + token."));
  assert.equal(refreshed.id, row.id);
  assert.match(refreshed.evidence, /Re-checked/);
  const listed = await runAsOrg(orgId, async (c) => listConnectorStatuses(c, orgId, { provider: "Printful" }));
  assert.equal(listed.length, 1);

  const fetched = await runAsOrg(orgId, async (c) => getConnectorStatus(c, orgId, "Printful", "listing"));
  assert.equal(fetched.id, row.id);
  assert.equal(await runAsOrg(orgId, async (c) => getConnectorStatus(c, orgId, "Printful", "order")), null);

  // A status without evidence is not recorded.
  await assert.rejects(
    runAsOrg(orgId, async (c) => recordConnectorStatus(c, orgId, "Printful", "order", "planned", "   ")),
    (err) => err.code === "invalid_connector_status",
  );
  // Unknown provider / capability / status are rejected, not stored.
  await assert.rejects(
    runAsOrg(orgId, async (c) => recordConnectorStatus(c, orgId, "NoSuchProvider", "order", "planned", "x")),
    (err) => err.code === "invalid_connector_status",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => recordConnectorStatus(c, orgId, "Printful", "teleport", "planned", "x")),
    (err) => err.code === "invalid_connector_status",
  );
  await assert.rejects(
    runAsOrg(orgId, async (c) => recordConnectorStatus(c, orgId, "Printful", "order", "live", "x")),
    (err) => err.code === "invalid_connector_status",
  );
});

test("marketplace-connectors: verifyConnectors records all 17 x 7 honestly", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await seedOrg(orgId, "mc2");
  const result = await runAsOrg(orgId, async (c) => verifyConnectors(c, orgId));
  assert.equal(result.recorded, 119, "17 providers x 7 capabilities");
  assert.equal(result.providers, 17);
  assert.equal(result.capabilities, 7);
  assert.equal(result.byStatus.verified ?? 0, 0, "nothing is verified without a live call");
  assert.equal(result.byStatus.connected ?? 0, 0, "nothing is connected without a live call");
  assert.match(result.note, /BLOCKED_EXTERNAL/);

  const rows = await runAsOrg(orgId, async (c) => listConnectorStatuses(c, orgId, {}));
  assert.equal(rows.length, 119);
  const byKey = Object.fromEntries(rows.map((r) => [`${r.provider}/${r.capability}`, r]));

  // Spot-checks against the research matrix.
  assert.equal(byKey["CJdropshipping/listing"].status, "sandbox");
  assert.equal(byKey["CJdropshipping/order"].status, "sandbox");
  assert.equal(byKey["CJdropshipping/pricing"].status, "not_supported", "CJ docs state there is no pricing API");
  assert.equal(byKey["AliExpress/order"].status, "planned");
  assert.equal(byKey["Printify/order"].status, "planned", "Printify has no sandbox mode — test orders are real and paid");
  assert.equal(byKey["Printful/listing"].status, "planned");
  assert.equal(byKey["Spocket/returns"].status, "not_supported", "no returns endpoint in Spocket's API");
  // Walmart (checked 2026-11-10): sandbox where the docs show a
  // sandbox environment for the API, planned where an API exists
  // but its sandbox coverage / payout action was not verified.
  assert.equal(byKey["Walmart/listing"].status, "sandbox");
  assert.equal(byKey["Walmart/inventory"].status, "sandbox");
  assert.equal(byKey["Walmart/pricing"].status, "sandbox");
  assert.equal(byKey["Walmart/order"].status, "sandbox");
  assert.equal(byKey["Walmart/returns"].status, "sandbox");
  assert.equal(byKey["Walmart/ads"].status, "planned", "SEM API exists but no sandbox coverage for ads was verified");
  assert.equal(byKey["Walmart/settlement"].status, "planned", "recon/payment-statement reports are read-only; no payout-initiation API");
  assert.match(byKey["Walmart/listing"].evidence, /2026-11-10/);
  assert.equal(result.byStatus.sandbox, 12, "CJ 3 sandbox rows (listing/inventory/order) + Walmart 5 (listing/inventory/pricing/order/returns) + Taobao 4 (listing/inventory/pricing/order)");
  // Bonanza (checked 2026-11-10): selling API exists but needs an
  // approved developer account + verified user token, and Bonanza
  // publishes NO sandbox — so nothing is above 'planned'.
  assert.equal(byKey["Bonanza/listing"].status, "planned");
  assert.equal(byKey["Bonanza/inventory"].status, "planned");
  assert.equal(byKey["Bonanza/pricing"].status, "planned");
  assert.equal(byKey["Bonanza/order"].status, "planned");
  assert.equal(byKey["Bonanza/ads"].status, "not_supported", "no ads API in the Bonapitit reference list");
  assert.equal(byKey["Bonanza/settlement"].status, "not_supported", "no settlement/payout API in the Bonapitit reference list");
  assert.equal(byKey["Bonanza/returns"].status, "not_supported", "no returns/RMA API in the Bonapitit reference list");
  // Newegg (added 2026-11-10): every capability is planned — a real
  // seller API exists for all seven, but no public sandbox and no
  // live call, so nothing is sandbox/connected/verified. Notably
  // ads IS supported (Sponsored Ads Management), unlike most
  // suppliers, and listing is feed-only (no direct REST create).
  for (const capability of CONNECTOR_CAPABILITIES) {
    assert.equal(byKey[`Newegg/${capability}`].status, "planned", `Newegg ${capability} is planned, never verified`);
    assert.match(byKey[`Newegg/${capability}`].evidence, /2026-11-10/);
  }
  assert.match(byKey["Newegg/ads"].evidence, /Sponsored Ads Management/);
  assert.match(byKey["Newegg/listing"].evidence, /DataFeed/);
  assert.match(byKey["Newegg/settlement"].evidence, /read-only/);
  // Mercado Libre (2026-11-10): all seven 'planned' — a real API
  // exists but there is no sandbox (test users only) and the app
  // needs validation before /items and site search answer.
  for (const capability of CONNECTOR_CAPABILITIES) {
    assert.equal(byKey[`MercadoLibre/${capability}`].status, "planned", `Mercado Libre ${capability} is planned, not sandbox/verified`);
  }
  assert.match(byKey["MercadoLibre/listing"].evidence, /test users only/);
  assert.match(byKey["MercadoLibre/listing"].evidence, /2026-11-10/);
  assert.match(byKey["MercadoLibre/pricing"].evidence, /ARS/);
  assert.match(byKey["MercadoLibre/settlement"].evidence, /Mercado Pago/);
  // Taobao (added 2026-11-10, registry-only): selling-side TOP seller
  // APIs, gated on China business registration; sandbox where the TOP
  // sandbox gateway exists, planned/not_supported where no endpoint
  // was verified. Never connected/verified.
  for (const capability of ["listing", "inventory", "pricing", "order"]) {
    assert.equal(byKey[`Taobao/${capability}`].status, "sandbox", `Taobao ${capability} has TOP APIs + sandbox gateway`);
    assert.match(byKey[`Taobao/${capability}`].evidence, /China business registration/, `Taobao ${capability} flags the gate`);
    assert.match(byKey[`Taobao/${capability}`].evidence, /2026-11-10/);
  }
  assert.equal(byKey["Taobao/ads"].status, "not_supported", "no TOP ads API — ads live in the Alimama Wanxiangtai console");
  assert.equal(byKey["Taobao/settlement"].status, "planned", "no payout/settlement API verified");
  assert.equal(byKey["Taobao/returns"].status, "planned", "no seller refund endpoint verified");
  assert.match(MARKETPLACE_CONNECTOR_MATRIX.Taobao.docs, /SELLING-side/, "Taobao entry states it is selling-side, unlike the Alibaba supply entry");
  assert.equal(result.byStatus.planned, 62, "40 base + Walmart 2 + Bonanza 4 + Newegg 7 + Mercado Libre 7 + Taobao 2");
  assert.equal(result.byStatus.not_supported, 45, "41 base + Bonanza 3 + Taobao 1");

  for (const capability of CONNECTOR_CAPABILITIES) {
    assert.equal(byKey[`Syncee/${capability}`].status, "not_supported", `Syncee has no public API (${capability})`);
    assert.equal(byKey[`SaleHoo/${capability}`].status, "not_supported", `SaleHoo has no API (${capability})`);
  }
  // Every row carries evidence naming its basis (2026-11-08 for
  // the original 12 providers, 2026-11-10 for Walmart, Bonanza,
  // Newegg, Mercado Libre, Taobao).
  for (const row of rows) {
    assert.ok(row.evidence.length > 20, `${row.provider}/${row.capability} needs real evidence`);
    assert.match(row.evidence, /2026-11-(08|10)/);
  }
  // The matrix in code covers exactly the 17 providers x 7 capabilities.
  assert.deepEqual(Object.keys(MARKETPLACE_CONNECTOR_MATRIX).sort(), [...CONNECTOR_PROVIDERS].sort());
  for (const provider of CONNECTOR_PROVIDERS) {
    assert.deepEqual(Object.keys(MARKETPLACE_CONNECTOR_MATRIX[provider]).filter((k) => k !== "docs").sort(), [...CONNECTOR_CAPABILITIES].sort());
  }

  // Re-running verify is an upsert, not a duplicate.
  const again = await runAsOrg(orgId, async (c) => verifyConnectors(c, orgId));
  assert.equal(again.recorded, 119);
  assert.equal((await runAsOrg(orgId, async (c) => listConnectorStatuses(c, orgId, {}))).length, 119);
});

test("marketplace-connectors: RLS isolation — another org sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await seedOrg(orgA, "mc-a");
  await seedOrg(orgB, "mc-b");
  await runAsOrg(orgA, async (c) => recordConnectorStatus(c, orgA, "Doba", "listing", "planned", "Retailer API; no public docs."));
  assert.equal((await runAsOrg(orgB, async (c) => listConnectorStatuses(c, orgB, {}))).length, 0);
  assert.equal(await runAsOrg(orgB, async (c) => getConnectorStatus(c, orgB, "Doba", "listing")), null);
});
