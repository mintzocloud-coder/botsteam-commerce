// @botsteam-commerce/commerce-core — Marketplace connector
// verification (Wave 0067, Builder C, §18 capability matrix).
//
// Honest statuses only, recorded from public documentation
// checked 2026-11-08 (see docs/commerce/INTEGRATION_MATRIX.md
// for the per-candidate evidence). Only 'test' is verified —
// that adapter lives in @botsteam-commerce/supplier and no
// candidate here is claimed verified without a live call.
//
// NO adapter is built here for the 12 candidates checked
// 2026-11-08: no candidate offers a public sandbox that needs
// no account credentials to prove the adapter code against.
// CJdropshipping documents a sandbox flag (isSandbox=1) but it
// still needs a CJ account API key; Printify states explicitly
// that it has NO sandbox mode and test orders are real, paid
// orders. Every other candidate needs an approved developer
// account / paid plan / API key. Building an adapter against
// docs alone, with no live call, would be exactly the
// fake-verified claim this registry exists to prevent — so the
// registry records the honest status and the adapter stays
// unbuilt until an owner-side account exists (BLOCKED_EXTERNAL,
// as in §18).
//
// Four exceptions (all 2026-11-10, all MOCK-VERIFIED clients
// only, none live-verified): Walmart (./marketplace-walmart.mjs,
// sandbox-first by construction), Bonanza (./marketplace-bonanza.mjs,
// read-only by default — Bonanza publishes no sandbox), Newegg
// (./marketplace-newegg.mjs, no public sandbox) and Mercado Libre
// (./marketplace-mercadolibre.mjs, test users only, no sandbox).
// Each client's registry rows stay sandbox/planned/not_supported
// until a live sandbox-or-live call is made with an owner-side
// account, exactly as the CJ pattern resolved this for suppliers:
// the client exists with mocked tests, but every capability stays
// unverified in the registry and gated calls refuse until
// verified_sandbox/live. Checked 2026-11-10 for Walmart, Bonanza,
// Newegg and Mercado Libre; the other 12 providers 2026-11-08.
//
// Taobao (added 2026-11-10) is registry-only — no client module
// was built (heaviest gate; schema-based publish path with no
// obtainable schema; no reachable mock surface) — so it is not a
// fifth exception; its rows stay sandbox/planned/not_supported
// until a live call exists.

import { z } from "zod";

export const CONNECTOR_PROVIDERS = [
  "CJdropshipping",
  "AliExpress",
  "DSers",
  "AutoDS",
  "Zendrop",
  "Spocket",
  "Syncee",
  "Doba",
  "SaleHoo",
  "Printful",
  "Printify",
  "Alibaba",
  "Walmart",
  "Bonanza",
  "Newegg",
  "MercadoLibre",
  "Taobao",
];

export const CONNECTOR_CAPABILITIES = [
  "listing",
  "inventory",
  "pricing",
  "order",
  "ads",
  "settlement",
  "returns",
];

export const CONNECTOR_STATUSES = [
  "not_supported",
  "planned",
  "sandbox",
  "connected",
  "verified",
  "degraded",
  "disconnected",
];

const CHECKED = "checked 2026-11-08 from public docs";
const CHECKED_WM = "checked 2026-11-10 from public docs";
const CHECKED_BONANZA = "checked 2026-11-10 from public docs";
const CHECKED_NEWEGG = "checked 2026-11-10 from public docs";
const CHECKED_ML = "checked 2026-11-10 from public docs";
const CHECKED_11_10 = "checked 2026-11-10 from public docs";

// Per-candidate evidence, from the public documentation read
// on 2026-11-08. Statuses: 'sandbox' only where the docs show
// a sandbox/test mode; 'planned' where a real API exists but
// needs an account, approval or paid plan; 'not_supported'
// where the vendor has no public API for the capability (or no
// API at all).
export const MARKETPLACE_CONNECTOR_MATRIX = {
  CJdropshipping: {
    docs: "developers.cjdropshipping.com — official API 2.0, API key → access token (180-day), sandbox via isSandbox=1 on order creation.",
    listing: { status: "sandbox", evidence: `Official API 2.0 with listing APIs (publishAsync/publishSync) + sandbox flag isSandbox=1; needs a CJ account API key. ${CHECKED}.` },
    inventory: { status: "sandbox", evidence: `Official API 2.0 with private-inventory stock APIs; sandbox flag exists; needs a CJ account API key. ${CHECKED}.` },
    pricing: { status: "not_supported", evidence: `CJ docs state explicitly: "CJ does not provide a pricing API" — prices are calculated by the caller. ${CHECKED}.` },
    order: { status: "sandbox", evidence: `Official API 2.0 order APIs with documented sandbox (isSandbox=1: no real payment or fulfilment); needs a CJ account API key. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the CJ public API docs. ${CHECKED}.` },
    settlement: { status: "planned", evidence: `Wallet/balance endpoints exist in the API surface but no settlement endpoint was verified in the public docs. ${CHECKED}.` },
    returns: { status: "planned", evidence: `Returns/disputes go through the Ticket APIs (create/track/reply); no returns-specific endpoint verified. ${CHECKED}.` },
  },
  AliExpress: {
    docs: "AliExpress Open Platform (portals.aliexpress.com) — Dropshipping API + Affiliate API; developer account + approved app + OAuth token; HMAC-MD5 signing.",
    listing: { status: "planned", evidence: `Dropshipping API (aliexpress.ds.*) covers product search/detail; needs an approved developer account + Drop Shipping app + OAuth token; no public sandbox found. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Dropshipping API returns stock per variant; same account/approval gate; no public sandbox found. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Product APIs return prices per variant; same account/approval gate. ${CHECKED}.` },
    order: { status: "planned", evidence: `Dropshipping order APIs place orders; order placement needs additional business verification; no public sandbox found. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the AliExpress Open Platform dropshipping surface. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API for dropshipping buyers in the public docs. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API in the public dropshipping docs. ${CHECKED}.` },
  },
  DSers: {
    docs: "dsers.dev — DSers Open API (Supplier App / Channel App); developer registration + DSers review before merchants can install.",
    listing: { status: "planned", evidence: `DSers Open API (Channel App) moves products toward a channel store; it is an app platform into DSers, not a direct supplier API; needs developer registration + DSers review. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same Channel App flow carries stock sync; same registration/review gate. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same Channel App flow; price sync is a paid DSers plan feature (Advanced $19.90/mo) on the merchant side. ${CHECKED}.` },
    order: { status: "planned", evidence: `Channel App syncs customer orders for supplier processing; auto-place works only for Alibaba.com / DSers Agent suppliers, not AliExpress. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the DSers Open API surface. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API in the DSers Open API surface. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API in the DSers Open API surface; tracking only. ${CHECKED}.` },
  },
  AutoDS: {
    docs: "autods.com — automation layer over 25+ supplier sources; no public developer API documentation found.",
    listing: { status: "planned", evidence: `No public developer API docs found; automation is account-login based and "API access is included with your account and plan" per AutoDS's own blog — no public endpoints to build against. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same: stock monitoring is a platform feature, no public API endpoints found. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same: price monitoring is a platform feature, no public API endpoints found. ${CHECKED}.` },
    order: { status: "planned", evidence: `Same: order fulfilment is a platform feature, no public API endpoints found. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API found. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API found. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API found. ${CHECKED}.` },
  },
  Zendrop: {
    docs: "support.zendrop.com — Zendrop MCP server (catalog:read, orders:read/write, my_products:write, billing:read); no public REST API.",
    listing: { status: "planned", evidence: `No public REST API (vendor FAQ: "Zendrop does not offer an API"); the Zendrop MCP server exposes catalog:read / my_products:write but needs a Zendrop account token; no public sandbox. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same MCP surface (catalog:read); account token required; no public sandbox. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same MCP surface; no dedicated pricing scope documented. ${CHECKED}.` },
    order: { status: "planned", evidence: `MCP scopes orders:read / orders:write; account token required; no public sandbox. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads scope in the Zendrop MCP docs. ${CHECKED}.` },
    settlement: { status: "planned", evidence: `MCP scope billing:read exists (billing info read-only); no settlement/payout write API. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns scope in the Zendrop MCP docs. ${CHECKED}.` },
  },
  Spocket: {
    docs: "developers.spocket.co / app.spocket.co/api/v1 — Platform REST API, OAuth2/API key; paid plan (Starter+) required.",
    listing: { status: "planned", evidence: `Platform REST API (base app.spocket.co/api/v1) covers product browsing + import; needs a paid Spocket account (Starter+); no public sandbox found. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same API covers inventory sync for imported products; paid account required. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same API returns supplier prices; paid account required. ${CHECKED}.` },
    order: { status: "planned", evidence: `Same API creates fulfilment orders + order status/tracking; paid account required. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the Spocket developer surface. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API in the Spocket developer surface. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns endpoint in the Spocket developer API (per current documentation). ${CHECKED}.` },
  },
  Syncee: {
    docs: "syncee.com — no public developer API found.",
    listing: { status: "not_supported", evidence: `No public developer API found for Syncee (supplier marketplace / data-feed platform, no API docs). ${CHECKED}.` },
    inventory: { status: "not_supported", evidence: `Same: no public API found. ${CHECKED}.` },
    pricing: { status: "not_supported", evidence: `Same: no public API found. ${CHECKED}.` },
    order: { status: "not_supported", evidence: `Same: no public API found. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `Same: no public API found. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `Same: no public API found. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `Same: no public API found. ${CHECKED}.` },
  },
  Doba: {
    docs: "doba.com — Retailer API (API key + secret) on higher plans; no public API documentation or sandbox found.",
    listing: { status: "planned", evidence: `Retailer API exists (API key + secret, higher plans; historical XML API); no public documentation or sandbox found — credentials are account-issued. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same Retailer API (inventory sync is a headline feature); no public docs/sandbox. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same Retailer API (real-time price sync); no public docs/sandbox. ${CHECKED}.` },
    order: { status: "planned", evidence: `Same Retailer API (automated order fulfilment); no public docs/sandbox. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API found. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API found. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API found. ${CHECKED}.` },
  },
  SaleHoo: {
    docs: "salehoo.com — supplier directory; vendor FAQ: no API.",
    listing: { status: "not_supported", evidence: `SaleHoo does not offer an API (vendor FAQ: "No, SaleHoo does not offer an API") — it is a supplier directory, not an integration surface. ${CHECKED}.` },
    inventory: { status: "not_supported", evidence: `Same: no API. ${CHECKED}.` },
    pricing: { status: "not_supported", evidence: `Same: no API. ${CHECKED}.` },
    order: { status: "not_supported", evidence: `Same: no API. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `Same: no API. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `Same: no API. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `Same: no API. ${CHECKED}.` },
  },
  Printful: {
    docs: "developers.printful.com — public REST API v2 (beta), private tokens / OAuth 2.0, OpenAPI spec; no sandbox — docs recommend a separate test store.",
    listing: { status: "planned", evidence: `Public REST API v2 with catalog + sync-product endpoints; needs a Printful account + private token; no sandbox environment (docs: "create a separate store to test scenarios in production cautiously"). ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same API (catalog availability / stock); account + token required; no sandbox. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same API (catalog prices, shipping rates); account + token required; no sandbox. ${CHECKED}.` },
    order: { status: "planned", evidence: `Same API (orders, estimates, tracking); account + token required; no sandbox — test orders are real. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the Printful developer surface. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API in the Printful developer surface. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API in the Printful developer surface (returns are dashboard-handled). ${CHECKED}.` },
  },
  Printify: {
    docs: "developers.printify.com — public REST API v1 (+v2 catalog), personal access token / OAuth 2.0, OpenAPI spec; explicitly NO sandbox.",
    listing: { status: "planned", evidence: `Public REST API (catalog, products, uploads) with a sandbox shop id for testing without a storefront; needs a Printify account + personal access token; API has NO sandbox mode — test orders hit real infrastructure and are paid. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same API (print providers, variant availability); account + token required; no sandbox mode. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same API (product/variant costs); account + token required; no sandbox mode. ${CHECKED}.` },
    order: { status: "planned", evidence: `Same API (submit orders, fetch status/tracking); account + token required; no sandbox mode — "you'll pay for the test order". ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the Printify developer surface. ${CHECKED}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API in the Printify developer surface (billing is dashboard-only). ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API in the Printify developer surface. ${CHECKED}.` },
  },
  Alibaba: {
    docs: "developer.alibaba.com / open.alibaba.com — Alibaba Open Platform; app key + secret, application approval required; docs largely Chinese-language.",
    listing: { status: "planned", evidence: `Alibaba Open Platform (incl. Taobao Global cross-border supply APIs) covers product data; needs a registered developer account + approved app (AppKey/AppSecret) + API permission groups; no public sandbox for dropshipping ordering found. ${CHECKED}.` },
    inventory: { status: "planned", evidence: `Same platform (product/stock data); same approval gate. ${CHECKED}.` },
    pricing: { status: "planned", evidence: `Same platform (product pricing); same approval gate. ${CHECKED}.` },
    order: { status: "planned", evidence: `Same platform (order/shipment APIs); same approval gate; cross-border supply registration takes ~1–2 days' approval. ${CHECKED}.` },
    ads: { status: "not_supported", evidence: `No ads API in the Alibaba Open Platform dropshipping surface found. ${CHECKED}.` },
    settlement: { status: "planned", evidence: `Platform docs cover seller settlements data, but no dropshipping-buyer settlement API was verified. ${CHECKED}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API verified in the public docs. ${CHECKED}.` },
  },
  Walmart: {
    docs: "developer.walmart.com — Marketplace API v3, OAuth 2.0 client ID+secret → 15-min access token (POST /v3/token); sandbox https://sandbox.walmartapis.com, production https://marketplace.walmartapis.com; Items/Inventory/Orders/Prices/Feeds/Returns/Reports + SEM ads APIs; no official Walmart MCP. Mock-verified client: packages/commerce-core/src/marketplace-walmart.mjs (no live call made).",
    listing: { status: "sandbox", evidence: `Marketplace API v3 Items API (GET /v3/items 300/min, GET /v3/items/{id} 900/min) + bulk MP_ITEM feed (10/hour, 25 MB); sandbox environment documented with sandbox keys from the Developer Portal; needs an approved Walmart Marketplace seller account + sandbox client ID/secret. ${CHECKED_WM}.` },
    inventory: { status: "sandbox", evidence: `Marketplace API v3 Inventory API (GET /v3/inventory?sku= 200/min, PUT /v3/inventory 200/min) + bulk inventory feed (10/hour, 5 MB); same sandbox environment and account gate; official first-call guide names inventory update as a safe sandbox write. ${CHECKED_WM}.` },
    pricing: { status: "sandbox", evidence: `Marketplace API v3 Price API (PUT /v3/price 100/hour; bulk PRICE_AND_PROMOTION feed 10/hour); same sandbox environment and account gate; official first-call guide names price update as a safe sandbox write. No standalone GET price endpoint was verified — price is read from item list/detail. ${CHECKED_WM}.` },
    order: { status: "sandbox", evidence: `Marketplace API v3 Orders API (GET /v3/orders 5000/min, GET /v3/orders/{id} 5000/min; acknowledge/ship/refund/cancel 60/min each) in the same sandbox environment; same account gate. MLMQ order-line migration in progress per the 2026-10-29 guide — re-check the reference before live use. ${CHECKED_WM}.` },
    ads: { status: "planned", evidence: `Sponsored Products (SEM) API exists (/v3/advertising/sem/campaigns 5/min, billing history 10/min) but no sandbox coverage for ads was verified in the public docs; needs an approved seller account + ad account. ${CHECKED_WM}.` },
    settlement: { status: "planned", evidence: `Recon report (GET /v3/report/reconreport/reconFile 100/min) + Payment Statement report (15/min) give read-only payout data; no payout-initiation API in the public docs; needs an approved seller account. ${CHECKED_WM}.` },
    returns: { status: "sandbox", evidence: `Marketplace API v3 Returns API (GET /v3/returns 50/min, POST /v3/returns/{returnOrderId}/refund 60/min) in the same sandbox environment; same account gate. ${CHECKED_WM}.` },
  },
  Bonanza: {
    docs: "api.bonanza.com — Bonapitit API: two POST endpoints (standard_request for search/lookup, secure_request for account/item editing), X-BONANZLE-API-DEV-NAME + X-BONANZLE-API-CERT-NAME headers, user token via fetchToken (user must verify; tokens expire 1 year after receipt); developer application approved usually in 1–2 business days; NO sandbox found in the public docs.",
    listing: { status: "planned", evidence: `Bonapitit addFixedPriceItem / reviseFixedPriceItem / endFixedPriceItem + getBoothItems / getSingleItem / findItemsByKeywords exist; needs an approved Bonanza developer account (dev ID + cert ID) + a seller-verified user token; no sandbox in the public docs, so writes are live operations. ${CHECKED_BONANZA}.` },
    inventory: { status: "planned", evidence: `Bonapitit updateInventory updates price + quantity for up to 99 items synchronously (>99 goes async; multi-variation items unsupported) and getBoothItems returns quantity per item; same developer-account + user-token gate; no sandbox. ${CHECKED_BONANZA}.` },
    pricing: { status: "planned", evidence: `No standalone pricing endpoint: price is a USD-double field on addFixedPriceItem / reviseFixedPriceItem / updateInventory, and currentPrice is returned on getBoothItems / getSingleItem; same developer-account + user-token gate. ${CHECKED_BONANZA}.` },
    order: { status: "planned", evidence: `Bonapitit getOrders (seller role; statuses Active/Cancelled/Completed/Incomplete/InProcess/Invoiced/Proposed/Shipped) + completeSale (feedback + shipping/tracking: carrier usps/ups/fedex/other) exist; no order-cancellation endpoint appears in the official reference list; same developer-account + user-token gate. ${CHECKED_BONANZA}.` },
    ads: { status: "not_supported", evidence: `No ads API in the Bonapitit reference list (api.bonanza.com/docs/reference). ${CHECKED_BONANZA}.` },
    settlement: { status: "not_supported", evidence: `No settlement/payout API in the Bonapitit reference list; getBoothStats is per-day booth statistics only, not settlement. ${CHECKED_BONANZA}.` },
    returns: { status: "not_supported", evidence: `No returns/RMA API in the Bonapitit reference list (returns are dashboard/message-handled). ${CHECKED_BONANZA}.` },
  },
  Newegg: {
    docs: "developer.newegg.com — official Newegg Marketplace API (Seller ID + Authorization API key + SecretKey headers; base https://api.newegg.com/marketplace/ for Newegg.com, /b2b/ for NeweggBusiness.com, /can/ for Newegg.ca; JSON or XML; TLS 1.2+; datetimes in PST). Credentials are requested in the Seller Portal (Settings > Data Feed Settings > API Settings, admin only) or from datafeeds@newegg.com; non-Elite sellers get 20% of Elite call limits; credentials deactivate after 90 days with no calls; FTP batch feeds shut down July 1, 2026. No public sandbox — the official SDKs' Simulation Mode runs locally without credentials and never touches Newegg's servers.",
    listing: { status: "planned", evidence: `Item creation and listing-detail updates go through DataFeed Management (SubmitFeed, ITEM_DATA) — the Item Management REST group covers inventory/price/status only and has no direct create endpoint; needs an approved Newegg seller account + API keys. No public sandbox. ${CHECKED_NEWEGG}.` },
    inventory: { status: "planned", evidence: `Get Item Inventory / Get Batch Inventory (POST contentmgmt/item/inventory?sellerid=, version 304 on B2B/CAN, 10,000 req/hr) return AvailableQuantity per Seller Part#; needs a seller account + API keys. No public sandbox. ${CHECKED_NEWEGG}.` },
    pricing: { status: "planned", evidence: `Get Item Price / Get Batch Price (POST contentmgmt/item/price?sellerid=, 10,000 req/hr) return SellingPrice/MAP/MSRP decimals, and Update Item Price exists; needs a seller account + API keys. No public sandbox. ${CHECKED_NEWEGG}.` },
    order: { status: "planned", evidence: `Order Management: Get Order Information (PUT ordermgmt/order/orderinfo, versions to 315), Get Order Status, Ship/Cancel/Confirm Order; order endpoints 1,000 req/hr; needs a seller account + API keys. No public sandbox. ${CHECKED_NEWEGG}.` },
    ads: { status: "planned", evidence: `Sponsored Ads Management is a full API (Newegg.com only): campaign/group/product/keyword search, add, status change, bid update, and performance reports; 1,000 req/hr; needs a seller account + API keys. No public sandbox. ${CHECKED_NEWEGG}.` },
    settlement: { status: "planned", evidence: `Settlement Summary Report exists (PUT reportmgmt/report/result, OperationType SettlementSummaryReportRequest, 500 req/hr) — read-only reporting only; payouts are weekly Net-15 ACH via the Seller Portal, with no payout-initiation API; needs a seller account + API keys. ${CHECKED_NEWEGG}.` },
    returns: { status: "planned", evidence: `RMA Management: Submit/Edit/Process/Get RMA plus courtesy refunds, and an RMA List Report (reportmgmt, 500 req/hr); needs a seller account + API keys. No public sandbox. ${CHECKED_NEWEGG}.` },
  },
  MercadoLibre: {
    docs: "developers.mercadolibre.com — official REST API, base https://api.mercadolibre.com; OAuth 2.0 Authorization Code flow (POST /oauth/token; access token 6h, refresh token 6 months); sites MLA/MLB/MLM/MLC/MCO/MPE/MLU; no sandbox, test users only.",
    listing: { status: "planned", evidence: `Official REST API: POST /items, PUT /items/{id}, GET /items/{id}, GET /users/{seller_id}/items/search; needs a DevCenter app + seller OAuth + LatAm seller account; /items/{id} and site search return 403 until the app is validated by Mercado Libre; no sandbox — test users only (10 per app, ever, non-deletable, on the production API). ${CHECKED_ML}.` },
    inventory: { status: "planned", evidence: `Stock is an item field (available_quantity, read/updated via GET/PUT /items/{id}); no separate inventory endpoint was verified in the public docs; same app + OAuth + seller-account gate as listing. ${CHECKED_ML}.` },
    pricing: { status: "planned", evidence: `Price is an item field (price + currency_id per site currency — ARS/BRL/MXN/CLP/COP/PEN/UYU — read/updated via GET/PUT /items/{id}); no separate pricing endpoint was verified; same app + OAuth + seller-account gate. ${CHECKED_ML}.` },
    order: { status: "planned", evidence: `Official REST API: GET /orders/search?seller={seller_id}, GET /orders/{order_id}, GET/PUT /shipments/{shipment_id}; needs seller OAuth; same app-validation and test-user-only limits as listing. ${CHECKED_ML}.` },
    ads: { status: "planned", evidence: `Mercado Ads (Product Ads) API exists — campaign list/metrics surface documented in the API coverage — but it needs the advertising scope on the app plus an active ads account; no ads endpoint shape was verified from the official docs in this pass. ${CHECKED_ML}.` },
    settlement: { status: "planned", evidence: `No settlement/payout endpoint was verified in the Mercado Libre marketplace API docs; seller payouts run through Mercado Pago, a separate API (api.mercadopago.com) with its own app and credentials — not verified in this pass. ${CHECKED_ML}.` },
    returns: { status: "planned", evidence: `Claims/mediations and returns surface exists in the API coverage (claims + returns resources); no returns-specific endpoint shape was verified from the official docs in this pass; needs seller OAuth. ${CHECKED_ML}.` },
  },  Taobao: {
    docs: "open.taobao.com — Taobao Open Platform (TOP) seller APIs; AppKey/AppSecret + MD5/HMAC-MD5 signing + seller OAuth session; formal gateway https://eco.taobao.com/router/rest, sandbox https://gw.api.tbsandbox.com/router/rest. SELLING-side (own Taobao/Tmall store) — NOT the Alibaba entry, which covers Alibaba Open Platform incl. Taobao Global cross-border supply APIs for resellers.",
    listing: { status: "sandbox", evidence: `GATE — China business registration required to sell: a domestic Taobao store needs a mainland-China-registered company (business license, real office, Chinese bank account, Alipay merchant account, Chinese phone); a personal C-shop needs a mainland resident ID card — foreign individuals/companies cannot open a store directly (Tmall Global or a Chinese partner/TP is the alternate route). Item APIs exist in the TOP library (schema-based publish alibaba.item.publish.submit, taobao.items.onsale.get, taobao.items.inventory.get, taobao.item.update.listing/delisting); sandbox gateway gw.api.tbsandbox.com exists in the current TOP SDK but still needs a developer account + approved app + seller authorization — no anonymous sandbox. ${CHECKED_11_10}.` },
    inventory: { status: "sandbox", evidence: `GATE — same China business registration + store + developer-app gate as listing (see listing). Stock APIs exist in the TOP library (taobao.item.quantity.update, taobao.skus.quantity.update, taobao.items.inventory.get, WLB taobao.wlb.item.batch.query); sandbox gateway exists but needs a developer account + approved app + seller authorization. ${CHECKED_11_10}.` },
    pricing: { status: "sandbox", evidence: `GATE — same China business registration + store + developer-app gate as listing (see listing). Price-update APIs exist in the TOP library (taobao.item.sku.price.update; Tmall taobao.item.price.update); price is otherwise a field on item/SKU APIs — no standalone pricing service. Sandbox gateway exists but needs a developer account + approved app + seller authorization. ${CHECKED_11_10}.` },
    order: { status: "sandbox", evidence: `GATE — same China business registration + store + developer-app gate as listing (see listing). Order APIs exist in the TOP library (taobao.trades.sold.get, taobao.trade.get, taobao.trade.fullinfo.get; sold-trade queries cover only the last 3 months per the API docs); sandbox gateway exists but needs a developer account + approved app + seller authorization. ${CHECKED_11_10}.` },
    ads: { status: "not_supported", evidence: `No TOP ads API verified in the public docs. Taobao ads run through Alibaba's Alimama Wanxiangtai console (Zhitongche/Gravity Cube merged into Wanxiangtai Aug 2024) — a separate, store-login-based system, not a TOP API. ${CHECKED_11_10}.` },
    settlement: { status: "planned", evidence: `GATE — same China business registration + store + developer-app gate as listing (see listing). Trade-amount reads exist (taobao.trade.amount.get, taobao.trade.confirmfee.get) but no payout/settlement API was verified in the public docs read. ${CHECKED_11_10}.` },
    returns: { status: "planned", evidence: `GATE — same China business registration + store + developer-app gate as listing (see listing). No seller after-sales/refund endpoint was verified in the public docs read (only affiliate tbk-order and OpenMall refund APIs, which are not seller after-sales); after-sales is buyer-initiated in-app with a seller response window — needs verification against the full TOP API library. ${CHECKED_11_10}.` },
  },
};

function connectorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const recordSchema = z.object({
  provider: z.enum(CONNECTOR_PROVIDERS),
  capability: z.enum(CONNECTOR_CAPABILITIES),
  status: z.enum(CONNECTOR_STATUSES),
  evidence: z.string().trim().min(1, "a connector status needs evidence — never record a status without saying what it is based on"),
});

// Record (or refresh) one provider × capability status row.
// Evidence is mandatory: a status without a basis is not recorded.
export async function recordConnectorStatus(client, orgId, provider, capability, status, evidence) {
  const parsed = recordSchema.safeParse({ provider, capability, status, evidence });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw connectorError("invalid_connector_status", `${first.path.join(".") || "input"}: ${first.message}`);
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO marketplace_connector_status (org_id, provider, capability, status, evidence, checked_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id, provider, capability)
     DO UPDATE SET status = EXCLUDED.status, evidence = EXCLUDED.evidence, checked_at = now(), updated_at = now()
     RETURNING *`,
    [orgId, parsed.data.provider, parsed.data.capability, parsed.data.status, parsed.data.evidence],
  );
  return row;
}

export async function getConnectorStatus(client, orgId, provider, capability) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM marketplace_connector_status WHERE provider = $1 AND capability = $2",
    [provider, capability],
  );
  void orgId;
  return row ?? null;
}

export async function listConnectorStatuses(client, orgId, { provider = null } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM marketplace_connector_status
      WHERE ($1::text IS NULL OR provider = $1)
      ORDER BY provider, capability`,
    [provider],
  );
  void orgId;
  return rows;
}

// Record the honest status of every §18 candidate × capability
// from the research matrix above. Nothing here is 'connected'
// or 'verified': no live call has been made for any candidate.
export async function verifyConnectors(client, orgId) {
  const byStatus = {};
  let recorded = 0;
  for (const provider of CONNECTOR_PROVIDERS) {
    for (const capability of CONNECTOR_CAPABILITIES) {
      const entry = MARKETPLACE_CONNECTOR_MATRIX[provider][capability];
      await recordConnectorStatus(client, orgId, provider, capability, entry.status, entry.evidence);
      byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
      recorded += 1;
    }
  }
  return {
    recorded,
    providers: CONNECTOR_PROVIDERS.length,
    capabilities: CONNECTOR_CAPABILITIES.length,
    byStatus,
    note: "No candidate is connected or verified: no live call was made — every candidate needs an owner-side account, approval or paid plan first (BLOCKED_EXTERNAL). Mock-verified clients exist for Walmart, Bonanza, Newegg and Mercado Libre (mocked tests only); none is a live verification.",
  };
}
