// @botsteam-commerce/commerce-core — Global Advertising Integration Hub
// (Wave 0059, design docs/commerce/ADS_HUB.md).
//
// One hub where a merchant connects advertising providers, generates
// product feeds from the shared catalog, configures tracking, creates
// campaigns only where authorized, imports performance, attributes
// conversions to real orders, gets budget recommendations, and is
// monitored — without ever claiming a capability the platform does
// not have.
//
// Honest capability rule (design §3): only `test` is `full_api`
// (sandbox adapter). `meta` has a connector but no linked account,
// so it is `reporting_only`, never `full_api`. Every other provider
// is `registry_only`: the registry records availability, auth kind,
// scopes and capabilities as documented — not as verified. Feeds
// are generated files, not live platform syncs. Attribution is
// first/last-touch from recorded clicks, not platform-reported
// attribution. No live campaign writes happen for any real provider.
//
// Reuse, not rebuild: the store budget gate is `assertStoreBudget`
// (multi-store-part3.mjs); campaign creation mirrors
// `addCampaign` in apps/storefront/src/ad-optimisation.mjs —
// `addCampaign` lives in the storefront app and cannot be imported
// from core, so createHubCampaign inserts into the same table with
// the same gate order (policy cap → assertStoreBudget → INSERT).
// Performance import mirrors `recordMetrics` the same way (the
// storefront's zod source enum does not admit 'import'; the raw
// upsert below is the same ON CONFLICT (campaign_id, metric_date)
// shape). Attribution copies the affiliate first-touch pattern
// (mv.mjs). The feed builder follows the buildAcpFeed pattern
// (agentic.mjs): live variants + primary offer + inventory.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, money is integer minor units, errors are Error
// objects with a `.code` property.

import { getActivePolicy, walkMachine } from "./ai-manager.mjs";
import { assertStoreBudget, checkStoreBudget } from "./multi-store-part3.mjs";
import { getStore } from "./multi-store.mjs";
import { computeOrderMargin } from "./analytics.mjs";
import { getCampaignReport } from "./reports.mjs";

function adsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ---------------------------------------------------------------------------
// Registry (§4) — static data, not a table. Availability is a property
// of the provider, not of a merchant.
// ---------------------------------------------------------------------------

export const ADS_REGIONS = ["NA", "LATAM", "EU", "IN", "SEA", "CN", "KR", "JP", "RU_CIS", "MENA", "AF", "OC"];
export const ADS_CATEGORIES = ["search", "social", "shopping", "marketplace", "native", "programmatic", "regional"];
export const ADS_INTEGRATIONS = ["full_api", "reporting_only", "manual", "registry_only"];

// Country (ISO 3166-1 alpha-2) → region. A coarse, documented scope —
// not a per-country legal claim. A country code that is not in this
// map is refused, never guessed.
export const COUNTRY_REGIONS = {
  // North America
  US: "NA", CA: "NA", MX: "NA", GT: "NA", BZ: "NA", SV: "NA", HN: "NA", NI: "NA", CR: "NA", PA: "NA",
  CU: "NA", DO: "NA", HT: "NA", JM: "NA", TT: "NA", BS: "NA", BB: "NA",
  // Latin America
  BR: "LATAM", AR: "LATAM", CL: "LATAM", CO: "LATAM", PE: "LATAM", VE: "LATAM", UY: "LATAM", PY: "LATAM",
  BO: "LATAM", EC: "LATAM",
  // Europe
  GB: "EU", DE: "EU", FR: "EU", IT: "EU", ES: "EU", NL: "EU", BE: "EU", CH: "EU", AT: "EU", SE: "EU",
  NO: "EU", DK: "EU", FI: "EU", IE: "EU", PT: "EU", PL: "EU", CZ: "EU", HU: "EU", RO: "EU", GR: "EU",
  UA: "EU", SK: "EU", SI: "EU", HR: "EU", RS: "EU", BG: "EU", LT: "EU", LV: "EU", EE: "EU", IS: "EU", LU: "EU",
  // India
  IN: "IN",
  // Southeast Asia
  SG: "SEA", TH: "SEA", VN: "SEA", ID: "SEA", MY: "SEA", PH: "SEA", KH: "SEA", LA: "SEA", MM: "SEA", BN: "SEA",
  // China / Korea / Japan
  CN: "CN", KR: "KR", JP: "JP",
  // Russia & CIS
  RU: "RU_CIS", BY: "RU_CIS", KZ: "RU_CIS", UZ: "RU_CIS", AM: "RU_CIS", GE: "RU_CIS", AZ: "RU_CIS",
  KG: "RU_CIS", TJ: "RU_CIS", TM: "RU_CIS", MD: "RU_CIS",
  // Middle East & North Africa
  AE: "MENA", SA: "MENA", IL: "MENA", EG: "MENA", QA: "MENA", KW: "MENA", BH: "MENA", OM: "MENA",
  JO: "MENA", LB: "MENA", IQ: "MENA", IR: "MENA", MA: "MENA", DZ: "MENA", TN: "MENA", LY: "MENA",
  // Africa (sub-Saharan)
  ZA: "AF", NG: "AF", KE: "AF", GH: "AF", ET: "AF", TZ: "AF", UG: "AF", SN: "AF", CI: "AF", CM: "AF",
  AO: "AF", ZM: "AF", ZW: "AF", MZ: "AF", NA: "AF",
  // Oceania
  AU: "OC", NZ: "OC", FJ: "OC", PG: "OC",
};

const DEFAULT_RATE_LIMIT = { limit: 100, windowSeconds: 3600 };

function providerEntry(entry) {
  return { rateLimit: DEFAULT_RATE_LIMIT, ...entry };
}

// The 30 registry providers + `test` (sandbox, not a marketing
// entry). `capabilities` are as documented, not as verified — see
// design §3. Only `test` is `full_api`; `meta` is `reporting_only`
// (connector exists, account unlinked); all others `registry_only`.
export const ADS_PROVIDERS = [
  providerEntry({ id: "google", name: "Google Ads", category: "search", availability: { type: "global" }, auth: "oauth2", scopes: ["adwords"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "registry_only", rateLimit: { limit: 1000, windowSeconds: 86400 }, notes: "No Google Ads connector exists in-repo; feeds and imports only." }),
  providerEntry({ id: "meta", name: "Meta Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["ads_read", "ads_management"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "reporting_only", rateLimit: { limit: 200, windowSeconds: 3600 }, notes: "Connector exists (meta_ads CLI) but the live check failed with FACEBOOK_ACCOUNT_LINK_REQUIRED: no Facebook account linked. Reporting/import only until Harshal links it — never full_api." }),
  providerEntry({ id: "microsoft", name: "Microsoft Advertising", category: "search", availability: { type: "global" }, auth: "oauth2", scopes: ["ads_read", "ads_manage"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "tiktok", name: "TikTok Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["ads.read", "ads.manage"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "pinterest", name: "Pinterest Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["ads:read", "ads:write"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "snapchat", name: "Snapchat Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["snapchat-marketing-api"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "amazon_ads", name: "Amazon Ads", category: "marketplace", availability: { type: "global" }, auth: "oauth2", scopes: ["advertising::campaign_management", "advertising::reporting"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "registry_only", notes: "The registry carries an \"Ads\" scope string for amazon_sp_api, but no Amazon Ads API call exists behind it." }),
  providerEntry({ id: "walmart", name: "Walmart Connect", category: "marketplace", availability: { type: "regions", regions: ["NA"] }, auth: "api_key", scopes: ["walmart_connect"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "ebay_ads", name: "eBay Ads", category: "marketplace", availability: { type: "global" }, auth: "oauth2", scopes: ["https://api.ebay.com/oauth/api_scope/sell.marketing"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "etsy_ads", name: "Etsy Ads", category: "marketplace", availability: { type: "global" }, auth: "oauth2", scopes: ["listings_r", "listings_w"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "mercado_ads", name: "Mercado Ads", category: "marketplace", availability: { type: "regions", regions: ["LATAM"] }, auth: "oauth2", scopes: ["read", "write"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "flipkart_ads", name: "Flipkart Ads", category: "marketplace", availability: { type: "regions", regions: ["IN"] }, auth: "api_key", scopes: ["flipkart_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "meesho_ads", name: "Meesho Ads", category: "marketplace", availability: { type: "regions", regions: ["IN"] }, auth: "api_key", scopes: ["meesho_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "shopee_ads", name: "Shopee Ads", category: "marketplace", availability: { type: "regions", regions: ["SEA"] }, auth: "api_key", scopes: ["shopee_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "lazada_ads", name: "Lazada Ads", category: "marketplace", availability: { type: "regions", regions: ["SEA"] }, auth: "api_key", scopes: ["lazada_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "reddit", name: "Reddit Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["adsread", "adswrite"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "linkedin", name: "LinkedIn Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["r_ads", "rw_ads"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "criteo", name: "Criteo", category: "programmatic", availability: { type: "global" }, auth: "api_key", scopes: ["criteo_api"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "taboola", name: "Taboola", category: "native", availability: { type: "global" }, auth: "api_key", scopes: ["taboola_api"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "outbrain", name: "Outbrain", category: "native", availability: { type: "global" }, auth: "api_key", scopes: ["outbrain_api"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "baidu", name: "Baidu Ads", category: "search", availability: { type: "regions", regions: ["CN"] }, auth: "api_key", scopes: ["baidu_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "tencent", name: "Tencent Ads", category: "regional", availability: { type: "regions", regions: ["CN"] }, auth: "api_key", scopes: ["tencent_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "naver", name: "Naver Ads", category: "search", availability: { type: "regions", regions: ["KR"] }, auth: "api_key", scopes: ["naver_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "kakao", name: "Kakao Moment", category: "regional", availability: { type: "regions", regions: ["KR"] }, auth: "api_key", scopes: ["kakao_moment"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "yandex", name: "Yandex Direct", category: "search", availability: { type: "regions", regions: ["RU_CIS"] }, auth: "oauth2", scopes: ["direct:api"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "line_ads", name: "LINE Ads", category: "regional", availability: { type: "regions", regions: ["JP", "SEA"] }, auth: "oauth2", scopes: ["line_ads"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "x_ads", name: "X Ads", category: "social", availability: { type: "global" }, auth: "oauth2", scopes: ["tweet.read", "ads.read"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "amazon_dsp", name: "Amazon DSP", category: "programmatic", availability: { type: "global" }, auth: "oauth2", scopes: ["advertising::campaign_management"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "the_trade_desk", name: "The Trade Desk", category: "programmatic", availability: { type: "global" }, auth: "api_key", scopes: ["the_trade_desk_api"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  providerEntry({ id: "dv360", name: "Display & Video 360", category: "programmatic", availability: { type: "global" }, auth: "oauth2", scopes: ["display-video"], capabilities: { feed: false, tracking: true, campaignCreate: true, reporting: true, attribution: false }, integration: "registry_only", notes: "No connector exists in-repo." }),
  // The sandbox provider — the only full_api provider in-repo.
  providerEntry({ id: "test", name: "Test (sandbox)", category: "search", availability: { type: "global" }, auth: "none", scopes: ["test:read", "test:write"], capabilities: { feed: true, tracking: true, campaignCreate: true, reporting: true, attribution: true }, integration: "full_api", rateLimit: { limit: 1000, windowSeconds: 60 }, notes: "Sandbox adapter for tests and demos. Not a real advertising platform." }),
];

export const ADS_PROVIDER_IDS = ADS_PROVIDERS.map((p) => p.id);

export function getProvider(providerId) {
  return ADS_PROVIDERS.find((p) => p.id === providerId) ?? null;
}

/** Registry filtered by availability + category + integration type. */
export function listProviders({ country, category, integration } = {}) {
  return ADS_PROVIDERS.filter((p) => {
    if (category && p.category !== category) return false;
    if (integration && p.integration !== integration) return false;
    if (country && !providerAvailability(p.id, country).allowed) return false;
    return true;
  });
}

/** `{ allowed, reason }`. Unknown country codes are refused, never guessed. */
export function providerAvailability(providerId, country) {
  const provider = getProvider(providerId);
  if (!provider) return { allowed: false, reason: `unknown provider: ${providerId}` };
  if (typeof country !== "string" || !/^[A-Z]{2}$/.test(country) || !COUNTRY_REGIONS[country]) {
    return { allowed: false, reason: `unknown country code: ${country} — refused, never guessed` };
  }
  if (provider.availability.type === "global") {
    return { allowed: true, reason: `${provider.name} is available globally` };
  }
  const region = COUNTRY_REGIONS[country];
  if (provider.availability.regions.includes(region)) {
    return { allowed: true, reason: `${provider.name} is available in region ${region}` };
  }
  return { allowed: false, reason: `${provider.name} is not available in region ${region} (available in ${provider.availability.regions.join(", ")})` };
}

function requireProvider(providerId) {
  const provider = getProvider(providerId);
  if (!provider) throw adsError("ads_unknown_provider", `unknown advertising provider: ${providerId}`);
  return provider;
}

async function getStoreCountry(client, orgId, storeId, explicitCountry) {
  const store = await getStore(client, orgId, storeId);
  const country = explicitCountry ?? store.default_country ?? null;
  if (!country) {
    throw adsError("ads_store_country_unknown", "the store has no default country — pass an explicit country to check availability");
  }
  return country;
}

async function getProviderConfig(client, orgId, storeId, providerId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM ads_hub_provider_configs WHERE org_id = $1 AND store_id = $2 AND provider = $3",
    [orgId, storeId, providerId],
  );
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Provider connections
// ---------------------------------------------------------------------------

/** Create a `disconnected` config — connected only after a successful
 * permission discovery. Plaintext credentials are refused: authRef
 * must be a `vault://` reference. The store country comes from the
 * store row (`default_country`); when the store has none, pass an
 * explicit `country`. */
export async function connectProvider(client, orgId, storeId, { provider, authRef, country } = {}) {
  const entry = requireProvider(provider);
  if (typeof authRef !== "string" || !/^vault:\/\//.test(authRef)) {
    throw adsError("ads_plaintext_auth_ref", "authRef must be a vault:// reference — plaintext credentials are refused");
  }
  const storeCountry = await getStoreCountry(client, orgId, storeId, country);
  const availability = providerAvailability(provider, storeCountry);
  if (!availability.allowed) {
    throw adsError("ads_provider_unavailable", availability.reason);
  }
  const existing = await getProviderConfig(client, orgId, storeId, provider);
  if (existing) {
    const { rows: [row] } = await client.query(
      "UPDATE ads_hub_provider_configs SET auth_ref = $1, updated_at = now() WHERE id = $2 RETURNING *",
      [authRef, existing.id],
    );
    return row;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ads_hub_provider_configs (org_id, store_id, provider, integration_type, status, auth_ref, scopes_granted)
     VALUES ($1, $2, $3, $4, 'disconnected', $5, '[]'::jsonb) RETURNING *`,
    [orgId, storeId, provider, entry.integration, authRef],
  );
  return row;
}

/** Walk the config to `disconnected` via the machine. Null when it is
 * not this org's config; the row itself when already disconnected. */
export async function disconnectProvider(client, orgId, configId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM ads_hub_provider_configs WHERE id = $1 AND org_id = $2",
    [configId, orgId],
  );
  if (!row) return null;
  if (row.status === "disconnected") return row;
  await walkMachine(client, "ads_hub_provider_configs", "ads_hub_provider_configs", configId, "disconnected");
  const { rows: [updated] } = await client.query(
    "SELECT * FROM ads_hub_provider_configs WHERE id = $1",
    [configId],
  );
  return updated;
}

/** Write ads_hub_permissions rows. `test` grants all required scopes;
 * every other provider has no live connector behind it, so discovery
 * returns `{ granted: [], missing: [...] }` — never a guessed grant.
 * On a full grant for `test`, the config moves disconnected →
 * connected. */
export async function discoverPermissions(client, orgId, configId) {
  const { rows: [config] } = await client.query(
    "SELECT * FROM ads_hub_provider_configs WHERE id = $1 AND org_id = $2",
    [configId, orgId],
  );
  if (!config) throw adsError("ads_provider_config_not_found", "no such provider config");
  const entry = requireProvider(config.provider);
  const granted = config.provider === "test";
  const grantedScopes = [];
  const missingScopes = [];
  for (const scope of entry.scopes) {
    await client.query(
      `INSERT INTO ads_hub_permissions (org_id, config_id, scope, granted)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (config_id, scope) DO UPDATE SET granted = EXCLUDED.granted, discovered_at = now()`,
      [orgId, config.id, scope, granted],
    );
    if (granted) grantedScopes.push(scope);
    else missingScopes.push(scope);
  }
  if (granted && config.status === "disconnected") {
    await walkMachine(client, "ads_hub_provider_configs", "ads_hub_provider_configs", config.id, "connected");
    await client.query(
      "UPDATE ads_hub_provider_configs SET connected_at = now(), scopes_granted = $1::jsonb, updated_at = now() WHERE id = $2",
      [JSON.stringify(entry.scopes), config.id],
    );
  } else if (granted) {
    await client.query(
      "UPDATE ads_hub_provider_configs SET scopes_granted = $1::jsonb, updated_at = now() WHERE id = $2",
      [JSON.stringify(entry.scopes), config.id],
    );
  }
  return { configId: config.id, provider: config.provider, granted: grantedScopes, missing: missingScopes };
}

// ---------------------------------------------------------------------------
// Feeds
// ---------------------------------------------------------------------------

export const ADS_FEED_FORMATS = ["google_shopping", "meta_catalog", "tiktok", "generic_csv"];

export function feedFormatForProvider(providerId) {
  if (providerId === "google") return "google_shopping";
  if (providerId === "meta") return "meta_catalog";
  if (providerId === "tiktok") return "tiktok";
  return "generic_csv";
}

const FEED_ROWS_SNAPSHOT_CAP = 100;

function mapFeedRow(format, base) {
  const price = `${(base.priceMinor / 100).toFixed(2)} ${base.currency}`;
  if (format === "google_shopping") {
    return { id: base.sku, title: base.title, description: base.description ?? null, link: `/products/${base.slug}`, price, availability: base.availability, image_link: null, brand: base.brand ?? null };
  }
  if (format === "meta_catalog") {
    return { id: base.sku, title: base.title, description: base.description ?? null, price, currency: base.currency, availability: base.availability, image_link: null, brand: base.brand ?? null };
  }
  if (format === "tiktok") {
    return { product_id: base.sku, title: base.title, price: (base.priceMinor / 100).toFixed(2), currency: base.currency, availability: base.availability, brand: base.brand ?? null };
  }
  return { sku: base.sku, name: base.title, price_minor: base.priceMinor, currency: base.currency, availability: base.availability, brand: base.brand ?? null };
}

/** Build feed rows from live products/variants + primary supplier
 * offer + inventory (the buildAcpFeed pattern). Tracked variants are
 * in stock only while available > reserved; untracked variants carry
 * availability `unknown`, never guessed. Rows with no usable price
 * go to `invalid_rows` BY NAME, never silently dropped. There is no
 * product-image column in the repo, so `image_link` is recorded as
 * null — never invented — and is not by itself an invalid row.
 * Writes a feed row + a generation row with row_count, invalid_rows
 * and a capped rows snapshot. */
export async function generateFeed(client, orgId, storeId, providerId, { limit = 100 } = {}) {
  requireProvider(providerId);
  const store = await getStore(client, orgId, storeId);
  void store;
  const format = feedFormatForProvider(providerId);
  const { rows } = await client.query(
    `SELECT p.id AS product_id, p.slug AS product_slug, p.name AS product_name, p.description,
            b.name AS brand_name,
            v.id AS variant_id, v.sku, v.price_minor, v.currency,
            so.cost_minor AS supplier_cost_minor,
            COALESCE(ir.available_quantity, 0) AS available_quantity,
            COALESCE(ir.reserved_quantity, 0) AS reserved_quantity,
            (ir.id IS NOT NULL) AS tracked
       FROM products p
       JOIN product_variants v ON v.product_id = p.id
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN supplier_offers so ON so.variant_id = v.id AND so.is_primary
       LEFT JOIN inventory_records ir ON ir.variant_id = v.id AND ir.org_id = $1
      WHERE p.store_id = $2 AND p.status = 'active' AND v.status = 'active'
      ORDER BY p.name ASC, v.sku ASC
      LIMIT $3`,
    [orgId, storeId, limit],
  );
  const validRows = [];
  const invalidRows = [];
  for (const r of rows) {
    const availability = !r.tracked ? "unknown" : (r.available_quantity - r.reserved_quantity > 0 ? "in_stock" : "out_of_stock");
    const base = {
      productId: r.product_id, variantId: r.variant_id, sku: r.sku, slug: r.product_slug,
      title: r.product_name, description: r.description, brand: r.brand_name,
      priceMinor: r.price_minor, currency: r.currency, availability,
      supplierCostMinor: r.supplier_cost_minor ?? null,
    };
    if (r.price_minor === null || r.price_minor <= 0) {
      invalidRows.push({ name: r.product_name, sku: r.sku, reason: "no usable price (price_minor is missing or zero) — a row without a price cannot be advertised" });
      continue;
    }
    validRows.push(mapFeedRow(format, base));
  }
  const { rows: [existing] } = await client.query(
    "SELECT * FROM ads_hub_feeds WHERE org_id = $1 AND store_id = $2 AND provider = $3",
    [orgId, storeId, providerId],
  );
  let feed;
  if (existing) {
    const { rows: [updated] } = await client.query(
      "UPDATE ads_hub_feeds SET row_count = $1, last_generated_at = now(), updated_at = now() WHERE id = $2 RETURNING *",
      [validRows.length, existing.id],
    );
    feed = updated;
  } else {
    const { rows: [created] } = await client.query(
      `INSERT INTO ads_hub_feeds (org_id, store_id, provider, format, status, row_count, last_generated_at)
       VALUES ($1, $2, $3, $4, 'draft', $5, now()) RETURNING *`,
      [orgId, storeId, providerId, format, validRows.length],
    );
    feed = created;
  }
  const { rows: [generation] } = await client.query(
    `INSERT INTO ads_hub_feed_generations (org_id, feed_id, row_count, invalid_rows, rows)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb) RETURNING *`,
    [orgId, feed.id, validRows.length, JSON.stringify(invalidRows), JSON.stringify(validRows.slice(0, FEED_ROWS_SNAPSHOT_CAP))],
  );
  return { feed, generation: { ...generation, rowCount: validRows.length, invalidRows, rows: validRows.slice(0, FEED_ROWS_SNAPSHOT_CAP) } };
}

// ---------------------------------------------------------------------------
// Tracking
// ---------------------------------------------------------------------------

export const ADS_TRACKING_TYPES = ["pixel", "tag", "server_api", "manual"];

/** Config record. Re-configuring the same store+provider updates the
 * record in place (the UNIQUE is org+store+provider). */
export async function configureTracking(client, orgId, storeId, { provider, trackingType, config = {} } = {}) {
  requireProvider(provider);
  if (!ADS_TRACKING_TYPES.includes(trackingType)) {
    throw adsError("ads_invalid_tracking_type", `tracking_type must be one of ${ADS_TRACKING_TYPES.join(", ")}`);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw adsError("ads_invalid_tracking_config", "tracking config must be a JSON object");
  }
  const store = await getStore(client, orgId, storeId);
  void store;
  const { rows: [existing] } = await client.query(
    "SELECT * FROM ads_hub_tracking WHERE org_id = $1 AND store_id = $2 AND provider = $3",
    [orgId, storeId, provider],
  );
  if (existing) {
    const { rows: [row] } = await client.query(
      "UPDATE ads_hub_tracking SET tracking_type = $1, config = $2::jsonb, updated_at = now() WHERE id = $3 RETURNING *",
      [trackingType, JSON.stringify(config), existing.id],
    );
    return row;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ads_hub_tracking (org_id, store_id, provider, tracking_type, config, status)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'inactive') RETURNING *`,
    [orgId, storeId, provider, trackingType, JSON.stringify(config)],
  );
  return row;
}

/** Record verification (verified_at + status active). Verification is
 * recorded from the owner's checklist confirmation — never claimed
 * from a probe the hub cannot run. */
export async function verifyTracking(client, orgId, trackingId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM ads_hub_tracking WHERE id = $1 AND org_id = $2",
    [trackingId, orgId],
  );
  if (!row) throw adsError("ads_tracking_not_found", "no such tracking config");
  if (row.status === "inactive") {
    await walkMachine(client, "ads_hub_tracking", "ads_hub_tracking", trackingId, "active");
  }
  const { rows: [updated] } = await client.query(
    "UPDATE ads_hub_tracking SET verified_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [trackingId],
  );
  return updated;
}

// ---------------------------------------------------------------------------
// Campaigns — through the same gates as addCampaign.
// ---------------------------------------------------------------------------

/** Create a hub campaign. Gate order (mirrors addCampaign in
 * apps/storefront/src/ad-optimisation.mjs, which lives in the
 * storefront app and cannot be imported from core):
 *   1. policy cap — the AI policy's dailyAdBudgetMinor, the same
 *      launch_ad rule checkMoneyStep enforces at plan execution
 *      (checkMoneyStep itself is private to ai-manager.mjs, so the
 *      rule is applied here, not re-implemented loosely);
 *   2. assertStoreBudget (store marketing budget, channel 'ads');
 *   3. INSERT into ad_campaigns.
 * The provider must have a hub config (or be `test`, which needs
 * none); the country must allow the provider. Non-`test` providers
 * have no live connector, so their campaigns are created `paused`
 * — they spend nothing until the platform work is done by hand.
 * (A config alone does not make a provider "connected" in the live
 * sense: discoverPermissions only ever grants `test`, so a
 * registry_only provider's campaign is always paused + manual.) */
export async function createHubCampaign(client, orgId, storeId, { provider, name, dailyBudgetMinor, currency, country } = {}) {
  const entry = requireProvider(provider);
  void entry;
  if (typeof name !== "string" || name.trim().length === 0 || name.trim().length > 100) {
    throw adsError("ads_invalid_campaign_name", "campaign name must be 1–100 characters");
  }
  if (!Number.isInteger(dailyBudgetMinor) || dailyBudgetMinor < 0) {
    throw adsError("ads_invalid_campaign_budget", "dailyBudgetMinor must be a non-negative integer in minor units");
  }
  const store = await getStore(client, orgId, storeId);
  const storeCountry = await getStoreCountry(client, orgId, storeId, country);
  const availability = providerAvailability(provider, storeCountry);
  if (!availability.allowed) {
    throw adsError("ads_provider_unavailable", availability.reason);
  }
  if (provider !== "test") {
    const config = await getProviderConfig(client, orgId, storeId, provider);
    if (!config) {
      throw adsError("ads_provider_not_connected", `no hub connection for provider ${provider} on this store — connect it first`);
    }
  }
  // 1. Policy cap (launch_ad rule).
  const policy = await getActivePolicy(client, orgId);
  if (policy && dailyBudgetMinor > policy.dailyAdBudgetMinor) {
    throw adsError("ads_policy_cap_exceeded", `daily budget ${dailyBudgetMinor} exceeds the policy cap ${policy.dailyAdBudgetMinor}`);
  }
  // 2. Store budget gate.
  await assertStoreBudget(client, orgId, storeId, "ads");
  // 3. INSERT — same columns addCampaign writes, plus the hub status.
  const status = provider === "test" ? "active" : "paused";
  const { rows: [row] } = await client.query(
    `INSERT INTO ad_campaigns (org_id, store_id, platform, name, status, daily_budget_minor, currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, name, status, platform, daily_budget_minor, currency`,
    [orgId, storeId, provider, name.trim(), status, dailyBudgetMinor, currency ?? store.default_currency],
  );
  return row;
}

// ---------------------------------------------------------------------------
// Performance import — mirrors recordMetrics.
// ---------------------------------------------------------------------------

/** Import one or more days of performance. Idempotent on
 * (campaign, date) via the same ON CONFLICT upsert recordMetrics
 * uses; source is `'import'`. Rows name their campaign — an unknown
 * campaign name is refused with the name in the error, never
 * silently skipped. */
export async function importPerformance(client, orgId, storeId, { provider, rows } = {}) {
  requireProvider(provider);
  if (!Array.isArray(rows) || rows.length === 0) {
    throw adsError("ads_invalid_import", "import needs a non-empty rows array");
  }
  const store = await getStore(client, orgId, storeId);
  void store;
  const imported = [];
  for (const input of rows) {
    const campaignName = input.campaignName ?? input.campaign ?? null;
    if (typeof campaignName !== "string" || campaignName.trim().length === 0) {
      throw adsError("ads_invalid_import", "every import row must name its campaign (campaignName)");
    }
    const { rows: [campaign] } = await client.query(
      "SELECT id FROM ad_campaigns WHERE store_id = $1 AND org_id = $2 AND name = $3",
      [storeId, orgId, campaignName.trim()],
    );
    if (!campaign) {
      throw adsError("ads_unknown_campaign", `unknown campaign: ${campaignName.trim()} — no campaign with that name on this store`);
    }
    const metricDate = input.metricDate ?? input.date ?? null;
    if (typeof metricDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(metricDate)) {
      throw adsError("ads_invalid_import", `row for campaign ${campaignName.trim()}: metricDate must be YYYY-MM-DD`);
    }
    const num = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
    const fields = {
      spendMinor: num(input.spendMinor ?? input.spend_minor ?? 0),
      impressions: num(input.impressions ?? 0),
      clicks: num(input.clicks ?? 0),
      conversions: num(input.conversions ?? 0),
      revenueMinor: num(input.revenueMinor ?? input.revenue_minor ?? 0),
    };
    for (const [key, value] of Object.entries(fields)) {
      if (value === null) throw adsError("ads_invalid_import", `row for campaign ${campaignName.trim()}: ${key} must be a non-negative integer`);
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO ad_metrics (org_id, store_id, campaign_id, metric_date, spend_minor, impressions, clicks, conversions, revenue_minor, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'import')
       ON CONFLICT (campaign_id, metric_date) DO UPDATE SET
         spend_minor = EXCLUDED.spend_minor, impressions = EXCLUDED.impressions,
         clicks = EXCLUDED.clicks, conversions = EXCLUDED.conversions,
         revenue_minor = EXCLUDED.revenue_minor, source = EXCLUDED.source, updated_at = now()
       RETURNING id, campaign_id, metric_date`,
      [orgId, storeId, campaign.id, metricDate, fields.spendMinor, fields.impressions, fields.clicks, fields.conversions, fields.revenueMinor],
    );
    imported.push({ ...row, campaignName: campaignName.trim(), metricDate: row.metric_date });
  }
  return imported;
}

// ---------------------------------------------------------------------------
// Clicks + attribution — the affiliate first-touch pattern (mv.mjs).
// ---------------------------------------------------------------------------

const SESSION_HASH_RE = /^[0-9a-f]{64}$/;

/** First click wins: INSERT ... ON CONFLICT (org_id,
 * session_token_hash) DO NOTHING. The hash must be a sha256 hex
 * digest (the ads_hub_clicks CHECK enforces this too). */
export async function recordAdClick(client, orgId, { sessionTokenHash, provider, campaignId = null } = {}) {
  requireProvider(provider);
  if (typeof sessionTokenHash !== "string" || !SESSION_HASH_RE.test(sessionTokenHash)) {
    throw adsError("ads_invalid_session_hash", "sessionTokenHash must be a 64-character lowercase hex sha256 digest");
  }
  if (campaignId !== null) {
    const { rows: [campaign] } = await client.query(
      "SELECT id FROM ad_campaigns WHERE id = $1 AND org_id = $2",
      [campaignId, orgId],
    );
    if (!campaign) throw adsError("ads_campaign_not_found", "no such campaign");
  }
  const { rows } = await client.query(
    `INSERT INTO ads_hub_clicks (org_id, session_token_hash, provider, campaign_id)
     VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, session_token_hash) DO NOTHING RETURNING *`,
    [orgId, sessionTokenHash, provider, campaignId],
  );
  return { recorded: rows.length === 1, click: rows[0] ?? null };
}

/** Attribute an order to its session's first ad click, idempotently
 * (UNIQUE org, order, model). Attributed revenue is the real order
 * total. The margin comes from computeOrderMargin and stays null
 * when its inputs are incomplete — never guessed. Returns null
 * when no click was recorded for the session. */
export async function attributeOrder(client, orgId, { orderId, sessionTokenHash, model = "first_touch" } = {}) {
  if (model !== "first_touch" && model !== "last_touch") {
    throw adsError("ads_invalid_attribution_model", "model must be first_touch or last_touch");
  }
  if (typeof sessionTokenHash !== "string" || !SESSION_HASH_RE.test(sessionTokenHash)) {
    throw adsError("ads_invalid_session_hash", "sessionTokenHash must be a 64-character lowercase hex sha256 digest");
  }
  const { rows: [click] } = await client.query(
    "SELECT provider, campaign_id FROM ads_hub_clicks WHERE org_id = $1 AND session_token_hash = $2",
    [orgId, sessionTokenHash],
  );
  if (!click) return null;
  const { rows: [order] } = await client.query(
    `SELECT mo.id, mo.total_minor FROM merchant_orders mo
      JOIN stores s ON s.id = mo.store_id
     WHERE mo.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  if (!order) throw adsError("ads_order_not_found", "no such order");
  const { rows: [inserted] } = await client.query(
    `INSERT INTO ads_hub_attributions (org_id, order_id, campaign_id, provider, model, weight_bps, attributed_revenue_minor)
     VALUES ($1, $2, $3, $4, $5, 10000, $6)
     ON CONFLICT (org_id, order_id, model) DO NOTHING RETURNING *`,
    [orgId, orderId, click.campaign_id, click.provider, model, Number(order.total_minor)],
  );
  let attribution = inserted ?? null;
  if (!attribution) {
    const { rows: [existing] } = await client.query(
      "SELECT * FROM ads_hub_attributions WHERE org_id = $1 AND order_id = $2 AND model = $3",
      [orgId, orderId, model],
    );
    attribution = existing ?? null;
  }
  const margin = await computeOrderMargin(client, orgId, orderId);
  // numeric columns arrive from node-pg as strings; the API contract is integer minor units.
  if (attribution) attribution.attributed_revenue_minor = Number(attribution.attributed_revenue_minor);
  return {
    attribution,
    marginMinor: margin.marginStatus === "complete" ? margin.realizedMarginMinor : null,
    marginStatus: margin.marginStatus,
  };
}

// ---------------------------------------------------------------------------
// Budget recommendations — a plan, never an applied change.
// ---------------------------------------------------------------------------

const REPORT_WINDOW_DAYS = 30;

function dateDaysAgo(n) {
  return new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
}
function dateTomorrow() {
  return new Date(Date.now() + 86400e3).toISOString().slice(0, 10);
}

/** Recommend shifts toward ROAS-positive campaigns within the store
 * cap, reading ad_metrics (via getCampaignReport) and the Strategy
 * Engine's per-product expected contribution for the reason text.
 * Every row is written with status `proposed` — a recommendation is
 * a plan, never an applied change. Re-running does not duplicate an
 * open proposal for the same campaign + action. */
export async function recommendBudget(client, orgId, storeId) {
  const store = await getStore(client, orgId, storeId);
  void store;
  const { rows: campaigns } = await client.query(
    "SELECT id, name, platform FROM ad_campaigns WHERE org_id = $1 AND store_id = $2 ORDER BY name",
    [orgId, storeId],
  );
  if (campaigns.length === 0) return [];
  const report = await getCampaignReport(client, orgId, { from: dateDaysAgo(REPORT_WINDOW_DAYS), to: dateTomorrow() });
  const byId = new Map(report.campaigns.map((c) => [c.campaignId, c]));
  // Store cap: active ads budgets, minus spend in their windows.
  let remainingCapMinor = null;
  const { rows: budgets } = await client.query(
    "SELECT id, cap_minor FROM store_marketing_budgets WHERE store_id = $1 AND channel = 'ads' AND status = 'active'",
    [storeId],
  );
  if (budgets.length > 0) {
    let remaining = 0;
    for (const b of budgets) {
      const check = await checkStoreBudget(client, orgId, storeId, b.id);
      remaining += check.remainingMinor ?? 0;
    }
    remainingCapMinor = remaining;
  }
  // Strategy Engine: best expected contribution per unit recorded
  // for this store (read-only — recommendBudget never writes an
  // evaluation). Used to enrich the reason, never to invent one.
  const { rows: [strategy] } = await client.query(
    `SELECT MAX(s.expected_contribution_minor)::int AS best
       FROM strategy_model_scores s JOIN strategy_evaluations e ON e.id = s.evaluation_id
      WHERE e.store_id = $1 AND s.applicable = true`,
    [storeId],
  );
  const bestContribution = strategy?.best ?? null;
  const created = [];
  for (const campaign of campaigns) {
    const metrics = byId.get(campaign.id);
    const spend = metrics?.spendMinor ?? 0;
    const revenue = metrics?.revenueMinor ?? 0;
    const roas = spend > 0 ? revenue / spend : null;
    let action;
    let amountMinor = null;
    let reason;
    if (roas !== null && roas > 1) {
      action = "shift_budget";
      const suggested = Math.round(spend * 0.1);
      amountMinor = remainingCapMinor === null ? suggested : Math.min(suggested, remainingCapMinor);
      reason = `${campaign.name} on ${campaign.platform} returned ROAS ${roas.toFixed(2)} on ${spend} minor spend with ${revenue} minor revenue — shifting budget toward it stays within the store cap.`;
      if (bestContribution !== null) reason += ` Strategy Engine best expected contribution for this store is ${bestContribution} minor per unit.`;
    } else if (roas !== null && roas < 1) {
      action = "pause";
      amountMinor = 0;
      reason = `${campaign.name} on ${campaign.platform} returned ROAS ${roas.toFixed(2)} on ${spend} minor spend with ${revenue} minor revenue — pause it before spending more.`;
    } else {
      action = "keep";
      reason = `${campaign.name} on ${campaign.platform} has no spend in the last ${REPORT_WINDOW_DAYS} days — nothing to shift yet.`;
    }
    const { rows: [open] } = await client.query(
      `SELECT id FROM ads_hub_optimizations
        WHERE org_id = $1 AND store_id = $2 AND campaign_id = $3 AND action = $4 AND status = 'proposed'`,
      [orgId, storeId, campaign.id, action],
    );
    if (open) continue;
    const { rows: [row] } = await client.query(
      `INSERT INTO ads_hub_optimizations (org_id, store_id, campaign_id, provider, action, amount_minor, reason, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'proposed') RETURNING *`,
      [orgId, storeId, campaign.id, campaign.platform, action, amountMinor, reason],
    );
    created.push(row);
  }
  return created;
}

// ---------------------------------------------------------------------------
// Monitoring — deduped alerts.
// ---------------------------------------------------------------------------

const STALE_DAYS = 7;

async function openAlert(client, orgId, { storeId, campaignId, provider, kind, severity, message }) {
  const { rows } = await client.query(
    `INSERT INTO ads_hub_alerts (org_id, store_id, campaign_id, provider, kind, severity, message, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')
     ON CONFLICT (org_id, store_id, campaign_id, provider, kind) WHERE status = 'open' DO NOTHING RETURNING *`,
    [orgId, storeId, campaignId, provider, kind, severity, message],
  );
  return rows[0] ?? null;
}

/** Check spend vs cap (ad_metrics + store_marketing_budgets), ROAS
 * below threshold (ROAS < 1 with spend > 0, via getCampaignReport),
 * stale performance (metrics exist but none in 7 days), and
 * disapproved creatives (rejected creative recommendations). Opens
 * deduped ads_hub_alerts — never a second open alert for the same
 * store+campaign+provider+kind. Note: ads_hub_alerts.campaign_id is
 * NOT NULL, so the store-level spend-vs-cap check opens one alert
 * per campaign of the store rather than a campaign-less row. */
export async function monitorCampaigns(client, orgId, storeId) {
  const store = await getStore(client, orgId, storeId);
  void store;
  const { rows: campaigns } = await client.query(
    "SELECT id, name, platform, status FROM ad_campaigns WHERE org_id = $1 AND store_id = $2 ORDER BY name",
    [orgId, storeId],
  );
  const created = [];
  // Spend vs cap.
  const { rows: budgets } = await client.query(
    "SELECT id, channel, period, cap_minor FROM store_marketing_budgets WHERE store_id = $1 AND channel = 'ads' AND status = 'active'",
    [storeId],
  );
  for (const budget of budgets) {
    const check = await checkStoreBudget(client, orgId, storeId, budget.id);
    if (check.withinCap === false) {
      for (const campaign of campaigns) {
        const alert = await openAlert(client, orgId, {
          storeId, campaignId: campaign.id, provider: campaign.platform, kind: "budget_cap", severity: "high",
          message: `Store marketing budget exceeded: ads/${budget.period} cap ${budget.cap_minor} minor, spent ${check.spentMinor} minor — pause a campaign or raise the cap first.`,
        });
        if (alert) created.push(alert);
      }
    }
  }
  // ROAS below threshold + stale performance.
  const report = await getCampaignReport(client, orgId, { from: dateDaysAgo(REPORT_WINDOW_DAYS), to: dateTomorrow() });
  const byId = new Map(report.campaigns.map((c) => [c.campaignId, c]));
  const staleCutoff = dateDaysAgo(STALE_DAYS);
  for (const campaign of campaigns) {
    const metrics = byId.get(campaign.id);
    const spend = metrics?.spendMinor ?? 0;
    const revenue = metrics?.revenueMinor ?? 0;
    if (spend > 0 && revenue / spend < 1) {
      const alert = await openAlert(client, orgId, {
        storeId, campaignId: campaign.id, provider: campaign.platform, kind: "low_roas", severity: "warning",
        message: `${campaign.name} on ${campaign.platform} has ROAS ${(revenue / spend).toFixed(2)} on ${spend} minor spend — below 1, it loses money on every minor spent.`,
      });
      if (alert) created.push(alert);
    }
    const { rows: [last] } = await client.query(
      "SELECT MAX(metric_date)::text AS last_date, COUNT(*)::int AS n FROM ad_metrics WHERE campaign_id = $1",
      [campaign.id],
    );
    if (last.n > 0 && last.last_date < staleCutoff) {
      const alert = await openAlert(client, orgId, {
        storeId, campaignId: campaign.id, provider: campaign.platform, kind: "stale_performance", severity: "warning",
        message: `${campaign.name} on ${campaign.platform} has no performance rows in ${STALE_DAYS} days (last ${last.last_date}) — its numbers are stale.`,
      });
      if (alert) created.push(alert);
    }
  }
  // Disapproved creatives: rejected creative recommendations.
  const { rows: rejected } = await client.query(
    `SELECT campaign_id FROM ad_recommendations
      WHERE org_id = $1 AND store_id = $2 AND kind = 'creative' AND status = 'rejected' AND campaign_id IS NOT NULL`,
    [orgId, storeId],
  );
  for (const rec of rejected) {
    const campaign = campaigns.find((c) => c.id === rec.campaign_id);
    if (!campaign) continue;
    const alert = await openAlert(client, orgId, {
      storeId, campaignId: campaign.id, provider: campaign.platform, kind: "disapproved_creative", severity: "warning",
      message: `A creative recommendation for ${campaign.name} on ${campaign.platform} was rejected — the creative is disapproved or unusable.`,
    });
    if (alert) created.push(alert);
  }
  return created;
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

function rateWindow(provider, now = new Date()) {
  const entry = requireProvider(provider);
  const windowSeconds = entry.rateLimit.windowSeconds;
  const startMs = Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000;
  return { windowStart: new Date(startMs).toISOString(), limit: entry.rateLimit.limit };
}

/** Read the current window. Returns `{ allowed, ... }` — it does not
 * throw; recordApiCall is the refusing call. */
export async function checkRateLimit(client, orgId, provider) {
  const { windowStart, limit } = rateWindow(provider);
  const { rows: [row] } = await client.query(
    "SELECT calls FROM ads_hub_rate_limits WHERE org_id = $1 AND provider = $2 AND window_start = $3",
    [orgId, provider, windowStart],
  );
  const calls = row?.calls ?? 0;
  return { provider, windowStart, calls, limit, remaining: Math.max(0, limit - calls), allowed: calls < limit };
}

/** Record one provider call. Refuses with `ads_rate_limited` when
 * the provider window is exhausted — never retries past a limit. */
export async function recordApiCall(client, orgId, provider) {
  const { windowStart, limit } = rateWindow(provider);
  const current = await checkRateLimit(client, orgId, provider);
  if (!current.allowed) {
    throw adsError("ads_rate_limited", `rate limit exhausted for ${provider}: ${current.calls}/${limit} calls in the current window starting ${windowStart}`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ads_hub_rate_limits (org_id, provider, window_start, calls, limit_per_window)
     VALUES ($1, $2, $3, 1, $4)
     ON CONFLICT (org_id, provider, window_start) DO UPDATE SET calls = ads_hub_rate_limits.calls + 1, updated_at = now()
     RETURNING *`,
    [orgId, provider, windowStart, limit],
  );
  return { provider, windowStart, calls: row.calls, limit, remaining: Math.max(0, limit - row.calls) };
}

// ---------------------------------------------------------------------------
// Optimization + alert transitions (admin).
// ---------------------------------------------------------------------------

async function transitionRow(client, orgId, table, entity, id, to) {
  const { rows: [row] } = await client.query(
    `SELECT * FROM ${table} WHERE id = $1 AND org_id = $2`,
    [id, orgId],
  );
  if (!row) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = $1 AND from_status IS NOT DISTINCT FROM $2 AND to_status = $3",
    [entity, row.status, to],
  );
  if (!edge) return null;
  await walkMachine(client, entity, table, id, to);
  const { rows: [updated] } = await client.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  return updated;
}

/** proposed → approved. */
export async function approveOptimization(client, orgId, optimizationId) {
  return transitionRow(client, orgId, "ads_hub_optimizations", "ads_hub_optimizations", optimizationId, "approved");
}

/** proposed → rejected. */
export async function rejectOptimization(client, orgId, optimizationId) {
  return transitionRow(client, orgId, "ads_hub_optimizations", "ads_hub_optimizations", optimizationId, "rejected");
}

/** approved → applied. Applying is a RECORD, not a platform write:
 * the owner makes the change by hand on the platform and then marks
 * the recommendation applied here. This function never touches any
 * advertising platform. */
export async function applyOptimization(client, orgId, optimizationId) {
  return transitionRow(client, orgId, "ads_hub_optimizations", "ads_hub_optimizations", optimizationId, "applied");
}

/** open → acknowledged. */
export async function acknowledgeAlert(client, orgId, alertId) {
  return transitionRow(client, orgId, "ads_hub_alerts", "ads_hub_alerts", alertId, "acknowledged");
}

/** open or acknowledged → resolved. */
export async function resolveAlert(client, orgId, alertId) {
  return transitionRow(client, orgId, "ads_hub_alerts", "ads_hub_alerts", alertId, "resolved");
}
