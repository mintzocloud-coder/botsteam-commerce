# INTEGRATION_MATRIX.md — providers, capabilities, status

Source: Master Spec §18, §25. Status: 2026-11-07 (P3-03 TESTED).
Rule (spec §0): never represent a supplier API as connected until
authenticated and verified end-to-end. No row here is "connected"
without live proof.

## PSP (payments) — master plan P3
| Provider | Capability | Status | Evidence |
|---|---|---|---|
| Test adapter (`test`) | createCheckoutSession, verifyCallbackSignature, queryPayment, capturePayment, refundPayment, queryRefund, listSettlements ([]) | VERIFIED (local) | P3-01: 15-check conformance + 3 tests on real PG; P3-03: 14 webhook tests |
| Razorpay | all 7 methods + webhooks | BLOCKED_EXTERNAL | Needs test keys — owner: "keys baad me" (7 Nov 13:28 IST). P3-04 |
| Stripe | all 7 methods + webhooks | BLOCKED_EXTERNAL | Same as Razorpay. P3-04 |

## Suppliers — master plan P4 (all BLOCKED_EXTERNAL on the first supplier account)
| Provider | Capability | Status |
|---|---|---|
| CJdropshipping | catalog, pricing, stock, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — sandbox/live BLOCKED_EXTERNAL on CJ account API key |
| Banggood | catalog, pricing, stock, freight, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — test-host/live BLOCKED_EXTERNAL on approved Banggood dropship account (VIP/Advanced/VVIP) + AppId/AppSecret |
| AliExpress | catalog, pricing, stock, freight, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — NO SANDBOX EXISTS (CONTRACT_ONLY createOrder); live verification BLOCKED_EXTERNAL on the owner's approved AliExpress app (Drop Shipping type) + business verification + OAuth token |
| Printify | catalog, pricing, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — NO SANDBOX, live orders are REAL + PAID; live BLOCKED_EXTERNAL on Printify account + Personal Access Token + shop connection |
| Spocket | catalog, pricing, stock, order, tracking (no freight quote) | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10, CONTRACT_ONLY) — live BLOCKED_EXTERNAL on owner's paid Spocket plan + API access; no sandbox exists |
| Doba | catalog, pricing, stock, freight, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — live BLOCKED_EXTERNAL on Doba account (higher plan with Retailer API access) + API key/secret + account API docs (base URL + endpoint paths are NOT public) |
| Wholesale2B | catalog, pricing, stock, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — wire contract UNVERIFIED (no public endpoint reference; all /v1/ paths are conventional guesses) — live BLOCKED_EXTERNAL on the owner's paid Wholesale2B plan ($99.99/mo, Download Product Data) + API credentials from the dashboard |
| Buy2Bee | catalog, pricing, stock, freight, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — PROVISIONAL endpoints (no public API docs exist); live BLOCKED_EXTERNAL on the owner's paid Buy2Bee plan (~$199/mo API plan, reported) + API access |
| TopDawg | catalog, pricing, stock, order, tracking | ADAPTER BUILT, MOCK-VERIFIED (2026-11-10) — endpoint map + live BLOCKED_EXTERNAL on Premier membership + API access (no public endpoint docs) |
| Printful / BigBuy / HyperSKU / EPROLO / Zendrop | per-provider adapter | NOT_STARTED (P4-14–P4-36) |
| DSers / AutoDS | official/approved workflows only | NOT_STARTED — gating review first; never assume support |
| Syncee / Modalyst / Inventory Source | discovery | NOT_STARTED |
| Generic CSV / SFTP / EDI feed | import/export connector | NOT_STARTED |
| Private supplier APIs / 3PL | per-supplier adapter | NOT_STARTED |

### Wave 0067 — §18 marketplace connector verification (2026-11-08, Builder C)
Public documentation checked for each §18 candidate (auth + sandbox
availability). Statuses use the registry states (`not_supported` /
`planned` / `sandbox` / `connected` / `verified` / `degraded` /
`disconnected`) and are recorded in `marketplace_connector_status`
via `verifyConnectors()` in
`packages/commerce-core/src/marketplace-connectors.mjs` (119 rows:
17 providers × 7 capabilities). **No candidate is `connected` or
`verified`: no live call was made for any candidate. Four
mock-verified clients exist (2026-11-10): Walmart
(`packages/commerce-core/src/marketplace-walmart.mjs`), Bonanza
(`marketplace-bonanza.mjs`), Newegg (`marketplace-newegg.mjs`) and
Mercado Libre (`marketplace-mercadolibre.mjs`) — their registry rows
stay sandbox/planned/not_supported until a live sandbox-or-live call
is made with an owner-side account. Taobao (added 2026-11-10) is
registry-only — no client module was built (heaviest gate; see the
Taobao evidence below).** No candidate offers a public sandbox that needs no
account credentials to prove adapter code against — CJ documents a
sandbox flag but still needs a CJ account API key, and Printify
states explicitly that it has NO sandbox mode (test orders are
real, paid orders). Building an adapter against docs alone, with
no live call, would be a fake-verified claim. Adapter work for
any candidate is BLOCKED_EXTERNAL on an owner-side account /
approval / paid plan.

| Provider | listing | inventory | pricing | order | ads | settlement | returns |
|---|---|---|---|---|---|---|---|
| CJdropshipping | sandbox | sandbox | not_supported | sandbox | not_supported | planned | planned |
| Banggood | sandbox | sandbox | planned | sandbox | not_supported | not_supported | not_supported |
| AliExpress | sandbox | sandbox | planned | contract_only | not_supported | not_supported | not_supported |
| Printify | not_supported | not_supported | planned | not_supported | not_supported | not_supported | planned |
| Wholesale2B | planned | planned | planned | planned | not_supported | not_supported | planned |
| Buy2Bee | sandbox | sandbox | planned | not_supported | not_supported | not_supported | not_supported |
| TopDawg | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| DSers | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| AutoDS | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| Zendrop | planned | planned | planned | planned | not_supported | planned | not_supported |
| Spocket | sandbox | sandbox | sandbox | contract_only | not_supported | not_supported | not_supported |
| Syncee | not_supported | not_supported | not_supported | not_supported | not_supported | not_supported | not_supported |
| Doba | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| SaleHoo | not_supported | not_supported | not_supported | not_supported | not_supported | not_supported | not_supported |
| Printful | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| Printify | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| Alibaba | planned | planned | planned | planned | not_supported | planned | not_supported |
| Walmart | sandbox | sandbox | sandbox | sandbox | planned | planned | sandbox |
| Bonanza | planned | planned | planned | planned | not_supported | not_supported | not_supported |
| Newegg | planned | planned | planned | planned | planned | planned | planned |
| Mercado Libre | planned | planned | planned | planned | planned | planned | planned |
| Taobao | sandbox | sandbox | sandbox | sandbox | not_supported | planned | planned |

Evidence per cell (checked 2026-11-08):
- **CJdropshipping** — official API 2.0 at developers.cjdropshipping.com; API key → access token (180-day); sandbox via `isSandbox=1` on order creation; listing APIs (publishAsync/publishSync) + private-inventory stock APIs exist. Pricing is `not_supported` because CJ docs state explicitly "CJ does not provide a pricing API". Settlement/returns are `planned` (wallet endpoints unverified; returns go through Ticket APIs).
- **Banggood** — official Open Platform v1 docs at api.banggood.com (all articles 2016-09-30/2016-10-14/2016-11-28, no newer public revision); AppId + AppSecret → `GET /getAccessToken` (token valid 2 hours, `expires_in` 7200), token passed as the `access_token` query parameter on every call, success = code 0. Test host `https://apibeta.banggood.com` with `apiTest=1` (documented per-endpoint "Test link"); there is NO sandbox flag and NO separate sandbox order concept — `createOrder` (ImportOrder) goes to the test host only, and whether a test-host import can later be charged on the production site is UNVERIFIED. API access is restricted to VIP / Advanced / VVIP dropshippers; AppId is bound to a verified store domain + a registered server IP (error 31010 otherwise); API is free; it is disabled automatically after 3 months with no orders. Daily quotas per AppID: GetAccessToken 100, GetCategoryList 100, GetProductList 500, GetProductInfo 200, GetProductStock 300, GetShipments 5000, ImportOrder 5000, other order APIs 5000 (error 41010 on excess). Pricing is `planned`: a `GetProductPrice` API is listed in the docs but its article was not read — sale prices ARE returned by GetProductInfo (warehouse_price + poa_price), so pricing is sourced, not missing. Payment has NO API (orders are paid by logging in to banggood.com) — settlement is `not_supported`; no cancel-order or dispute/returns endpoint is documented — returns are `not_supported`. No keyword search exists: products are listed by (sub-)category only (GetProductList, 20/page). English only (`lang=en`); only the sale price is returned via API.
- **Wholesale2B** — official API page at wholesale2b.com/dropship-api-plan.html (read 2026-11-10) is marketing copy ONLY: it publishes NO endpoint reference — no base URL, no auth scheme, no endpoint paths, no request/response shapes, no error codes, no rate limits, no sandbox. No public developer docs, OpenAPI spec or API reference exists anywhere searchable; the API credentials and docs live inside the paid-plan dashboard. NO official or community Wholesale2B MCP exists. The W2B API is part of the "Download Product Data" plan ($99.99/month, $899.91/year; CSV/XML/API feeds, up to 10,000 items — one 2026 review says 20,000, conflicting and unverified); free signup needs no credit card, a paid plan is required for API access; 3% order-processing fee where Wholesale2B handles fulfillment. Orders are processed automatically within one business day and routed to the best supplier by availability/delivery speed; payment runs through the verified account (PayPal / Stripe / Authorize.net); tracking is pushed back via webhooks; returns/cancelation management is claimed but no endpoint is documented. The adapter therefore uses UNVERIFIED conventional REST paths (`/v1/products`, `/v1/products/{id}/variants`, `/v1/inventory`, `/v1/orders`, `/v1/orders/{id}`, `/v1/orders/{id}/cancel`, `/v1/orders/{id}/returns`) under a placeholder base URL with a `Bearer` API-key header — every one of them must be confirmed against the dashboard docs before any live call. Pricing is sourced (flat USD wholesale price per variant, integer minor units via decimal-string parsing); freight is `not_supported` (no freight-rate endpoint documented anywhere — shipping cost is unknown, never guessed); settlement is `not_supported` (no balance endpoint; payment is via the verified account at order time, no standalone pay call); returns are `planned` (claimed, undocumented). Keyword search IS supported (products filterable by keyword/category). Sellers operate in USA, Canada, UK (per reviews); coverage elsewhere is UNVERIFIED.
- **Buy2Bee** — LUXURY-ONLY designer-fashion dropshipper (clothing, accessories, shoes, handbags, kids'); warehouses Milan, Italy + Los Angeles, USA; reported fulfilment 24–48 hours, US shipping 3–6 business days; returns window reported as 21 days in one directory and "send back within 30 days" in another (UNVERIFIED — never asserted). NO PUBLIC API DOCUMENTATION EXISTS (verified 2026-11-10 by web + site search): no endpoint list, no base URL, no auth scheme, no sandbox, no rate limits — the API is a paid plan (~$199/month for API access, $249/month Shopify module, per directory reports; the current Shopify app "Buy2bee Sync" by Zeron Srl lists at $89/month) whose docs are issued to paying accounts only. The adapter therefore implements a PROVISIONAL standard-REST shape (base `https://api.buy2bee.com` UNVERIFIED, `Authorization: Bearer <apiKey>` UNVERIFIED, `GET /api/v1/products`, `/api/v1/products/{id}/variants`, `/api/v1/products/{id}/stock`, `GET /api/v1/shipping/rates`, `GET /api/v1/orders/{id}`, `GET /api/v1/orders/{id}/tracking`) that MUST be corrected against the account-issued docs before any live call. `createOrder` has NO live path: it goes ONLY to an explicitly supplied sandbox host (`sandboxBaseUrl`) and without one refuses with `supplier_buy2bee_create_order_unverified` (CONTRACT_ONLY). No MCP exists for Buy2Bee (searched 2026-11-10) — the adapter talks directly to the API, CJ pattern. Payment, balance, cancel and dispute have NO documented endpoint — all four are explicit unsupported errors, never faked.
- **TopDawg** — official pages at topdawg.com (Retailers FAQ, Custom Integration / API & CSV, Sales Channels, Privacy Policy last modified 2025-08-01; read in full 2026-11-10). The API EXISTS ("our powerful Dropshipping API and bulk CSV tools"; "automate product imports, sync inventory in real time, and streamline fulfillment"; tracking "usually updated within 24 hours"), but TopDawg publishes NO public developer documentation — no endpoint list, no base URL, no auth header scheme, no rate limits, no sandbox, no payload schemas — so the adapter ships with NO endpoint map and every data-plane method refuses with `supplier_topdawg_api_undocumented` until the caller supplies a verified map from the Premier-member API docs. API access is Premier-members-only (Retailers FAQ, verbatim: "Yes, the API access add-on is available only to Premier members."); plans are Start-Up free (browse only), Business $49.99/mo ($34.99/mo billed annually), Scale $99.99/mo ($69.99/mo annually), Premier $199.99/mo ($139.99/mo annually), priced per integration, plus unpublished order-processing fees. Auth is an API token valid at most 1 year, rotated annually (Privacy Policy). Catalog is 500,000+ products from 3,000+ US suppliers in 12 departments, shipped from US warehouses in typically 2–5 days via USPS/UPS/FedEx; TopDawg covers shipping costs with prepaid labels. No freight-quote, balance, payment, cancel-order or dispute/returns endpoint is documented in any public source — settlement and returns are `not_supported`, and the adapter refuses those methods rather than faking them. Listing/inventory/pricing/order are `planned`: the capability families are confirmed (product imports, inventory/pricing sync, order routing, tracking) but no endpoint is verified. No official or community TopDawg MCP exists for seller ops.
- **AliExpress** — Open Platform Dropshipping API (portals.aliexpress.com); developer account + approved Drop Shipping app + OAuth token, HMAC-MD5 signing; no public sandbox found; order placement needs additional business verification.
- **Printify** — public REST API v1 (+v2 catalog) at developers.printify.com, Personal Access Token (valid 1 year, My Profile -> Connections) / OAuth 2.0, OpenAPI spec; explicitly NO sandbox mode — the word "sandbox" appears ZERO times in the full official reference (verified 2026-11-10), so test orders are real, paid orders and `create_order` stays CONTRACT_ONLY until the owner authorises a live order with a budget. Auth: `Authorization: Bearer <token>` + a required `User-Agent` header; scopes shops.read / catalog.read / products.read / orders.read / orders.write / print_providers.read. Base `https://api.printify.com/v1/`. Rate limits per integration (per account, not per token): global 600/min, catalog 100/min on top, 429 on excess, product publishing 200/30 min, error responses under 5%. Print-on-demand: NO stock count anywhere — a variant carries only `is_available` (boolean); the adapter encodes it as stock 1 ("at least one unit can be made to order", a lower bound, never a measured count) / 0, and `createOrder` checks the boolean, never the count. Money is ALREADY integer cents everywhere (variant `price`/`cost`, order `total_price`/`total_shipping`/`total_tax`, line-item `cost`/`shipping_cost`, shipping quotes) — no decimal conversion; variant `priceMinor` is the FULFILLMENT COST (`variant.cost`), not the merchant's retail price (`variant.price`). No keyword search: shop products list is paginated only, so the query is a client-side title filter. Freight is `POST orders/shipping.json` (cents per method: standard/express/priority/printify_express/economy) with days from catalog `handling_time` (days). Orders are charged to the merchant's stored payment method at submission (failed charge = `payment-not-received`, retried from the dashboard) — payment is `not_supported` (no pay API) and there is NO balance endpoint (the word "balance" appears nowhere in the reference). Cancel exists but only for on-hold / payment-not-received orders; disputes go through Support Requests (refund/reprint, reason enum, 1/min per user). Shipping methods 1 standard / 2 priority / 3 printify_express / 4 economy. Order creation does NOT send to production — `send_to_production` is a separate call the adapter deliberately never makes.
- **DSers** — DSers Open API at dsers.dev (Supplier App / Channel App); developer registration + DSers review before merchants can install; auto-place works only for Alibaba.com / DSers Agent suppliers, not AliExpress.
- **AutoDS** — no public developer API documentation found; automation is account-login based, "API access is included with your account and plan" per AutoDS's own blog — no public endpoints to build against.
- **Zendrop** — no public REST API (vendor FAQ: "Zendrop does not offer an API"); Zendrop MCP server (support.zendrop.com) exposes catalog:read, orders:read/write, my_products:write, billing:read — account token required, no public sandbox.
- **Spocket** — Platform REST API, Bearer API key (OAuth2 partner flow also described, unverified); official docs at developers.spocket.co could NOT be fetched 2026-11-10, so every path/field below is third-party-attributed and UNVERIFIED (RapidDev guides, Mar–Jul 2026). Base URL is CONTESTED: app.spocket.co/api/v1 (Lovable, the only source that states it flatly) vs api.spocket.co/v1 (FlutterFlow) vs api.spocket.co (Retool, hedged) — the adapter defaults to app.spocket.co/api/v1, overridable via `baseUrl`, and the correct host must be confirmed against the official docs or a live account before any live call. Plan tier for API access is CONTESTED too: Starter+ (Lovable) vs Pro+ (Retool) vs Empire+ (Bolt) — the live gate is the owner's paid plan + API access. Endpoints attributed (all unverified): GET /products (search, pagination via total_count + page/limit), GET /products/{id} (detail + variants, supplier price = cost, suggested retail_price, inventory, ship_from_us/ship_from_eu, processing time), GET /orders/{id} (status + tracking number/carrier), GET /suppliers. Rate limits are NOT publicly documented; the client throttles to 1 req/s by default. NO SANDBOX exists in any source — `createOrder` is CONTRACT_ONLY and refuses (`supplier_spocket_order_unverified`) until an owner verifies a live order; standalone order creation is itself contested (one guide says it "flows through Shopify or WooCommerce stores rather than a standalone REST endpoint"). NO freight/shipping-rate endpoint is documented (products carry processing time + supplier location only) — freight is `not_supported` and `quoteFreight` refuses, never guesses. NO balance/wallet, standalone payment, cancel-order or dispute/returns endpoint is documented — all four refuse with named errors, never faked (orders are charged to the account's payment method at creation; refunds/cancellations and disputes go through Spocket's dashboard return process / supplier support tickets). NO Spocket dropshipping MCP exists: the "Spocket MCP" on APIs.io and spocket.dev is a different product (an AI-agent hosting platform, spockethosting.com), verified 2026-11-10 — this adapter talks directly to the REST API, like CJ.
- **Syncee** — no public developer API found.
- **Doba** — Retailer API v2.0 exists (doba.com storefront guide, 2026-03-05: a "modern RESTful API" with "custom webhooks, real-time tracking updates, and bespoke inventory management solutions"); auth is "industry-standard OAuth 2.0 and encrypted API protocols" with secure tokens; dashboard issues an API key + API secret (Account / integration settings) and API access is a HIGHER-PLAN feature (a free/expired account cannot generate usable credentials); rate limits are plan-tiered at 3 req/s / 5 req/s. Platform (doba.com, 2026): 1,000+ verified suppliers, 1.5M+ products, ~90% of products in US warehouses, 2–5 day US shipping; prices USD. BUT Doba publishes NO public endpoint reference: no developer docs site, no OpenAPI spec, no public base URL, no public endpoint paths, no public sandbox/test mode, no public error-code list (four search rounds, 2026-11-10) — the v2.0 docs live inside the Doba account only. Every path in the adapter (`/oauth/token`, `/v2/products`, `/v2/inventory`, `/v2/shipping/quotes`, `/v2/orders`, …) is an ASSUMED conventional REST v2.0 shape, and the adapter carries `pathsUnverified: true` + `contractOnly: true`; the factory REQUIRES a `baseUrl` in options (never guessed). The ORIGINAL Doba API (2011) was XML (public demo at doba.com/developer-demo/20110301/Retailer/List/items) and is superseded — NOT used. No Doba MCP exists for seller ops. Payment has NO endpoint in any public Doba API material (orders are paid through the Doba account) — settlement is `not_supported`; no dispute/returns endpoint appears in any public material — returns are `not_supported`. Pricing is `planned`: variant prices are carried by the assumed product-detail response. Keyword search is implemented via an assumed `search` parameter (UNVERIFIED — the public material does not say whether v2.0 supports it).
- **SaleHoo** — no API (vendor FAQ: "SaleHoo does not offer an API"); supplier directory only.
- **Printful** — public REST API v2 (beta) at developers.printful.com, private tokens / OAuth 2.0, OpenAPI spec; no sandbox environment — docs recommend "create a separate store to test scenarios in production cautiously".
- **Printify** — public REST API v1 (+v2 catalog) at developers.printify.com, personal access token / OAuth 2.0, OpenAPI spec; explicitly NO sandbox mode — "test orders hit real infrastructure... you'll pay for the test order". A Custom Integration shop gives a sandbox shop ID, not a sandbox API.
- **Alibaba** — Alibaba Open Platform (developer.alibaba.com / open.alibaba.com); AppKey/AppSecret + application approval + API permission groups; docs largely Chinese-language; cross-border supply registration takes ~1–2 days' approval; no public sandbox for dropshipping ordering found.
- **Walmart** — Marketplace API v3 at developer.walmart.com (checked 2026-11-10): OAuth 2.0 client credentials (`POST /v3/token`, 15-min access token); sandbox `https://sandbox.walmartapis.com`, production `https://marketplace.walmartapis.com`; Items/Inventory/Price/Orders/Returns/Feeds/Reports + SEM ads APIs; no official Walmart MCP. Mock-verified client: `packages/commerce-core/src/marketplace-walmart.mjs` (no live call made). No seller onboarding API; no payout-initiation API (recon + payment-statement reports are read-only); no standalone GET price endpoint verified; no official client library; no buyer-messaging API verified.
- **Bonanza** — Bonapitit API at api.bonanza.com (checked 2026-11-10): two POST endpoints, `standard_request` (search/lookup, `X-BONANZLE-API-DEV-NAME` only) and `secure_request` (account/item editing, dev-name + `X-BONANZLE-API-CERT-NAME`); writes act for a seller via a user token (`fetchToken` returns authToken + authenticationURL the seller must visit to verify; tokens expire 1 year after receipt); developer application approved usually in 1–2 business days. Listing/inventory/pricing/order are `planned` (`addFixedPriceItem` / `reviseFixedPriceItem` / `endFixedPriceItem`, `updateInventory` ≤99 items synchronous, `getBoothItems` / `getSingleItem` / `findItemsByKeywords`, `getOrders` seller role + `completeSale` tracking/feedback; price is a USD-double field, no standalone pricing endpoint; no order-cancellation endpoint in the reference list). Ads/settlement/returns are `not_supported` (no such endpoints in the reference list; `getBoothStats` is per-day booth statistics, not settlement). NO sandbox anywhere in the public docs — writes are live operations, so the client is read-only by default.
- **Newegg** — Marketplace API at developer.newegg.com (checked 2026-11-10): Seller ID (4-character) + `Authorization` API key + `SecretKey` headers; base `https://api.newegg.com/marketplace/` (US), `/b2b/`, `/can/`; JSON/XML; TLS 1.2+; datetimes PST. Keys via Seller Portal (Settings > Data Feed Settings > API Settings, admin only) or datafeeds@newegg.com. Listing is feed-only (DataFeed `ITEM_DATA`, no REST create); inventory/price via `contentmgmt` (10,000 req/hr); orders 1,000 req/hr; reports 500 req/hr; full Sponsored Ads Management API (Newegg.com only). Settlement is report-only (weekly Net-15 ACH via portal, no payout API). No public sandbox (SDK Simulation Mode is local-only). Non-Elite sellers get 20% of Elite limits; credentials deactivate after 90 days idle; FTP batch feeds shut down July 1, 2026.
- **Mercado Libre** — REST + OAuth 2.0 API at developers.mercadolibre.com (checked 2026-11-10): base `https://api.mercadolibre.com`; Authorization Code flow (`POST /oauth/token`, access token 6h, refresh 6 months); sites MLA/MLB/MLM/MLC/MCO/MPE/MLU (ARS/BRL/MXN/CLP/COP/PEN/UYU). Endpoints: `POST/PUT/GET /items`, `GET /users/{id}/items/search`, `GET /sites/{site}/search`, `GET /orders/search?seller=`, `GET /orders/{id}`, `GET/PUT /shipments/{id}`; webhooks exist. NO sandbox — test users only (real accounts on the production API, 10/app, ever, non-deletable). Fresh apps get `403 access_denied` on `/items` + site search until Mercado Libre validates the app. No settlement endpoint (payouts via separate Mercado Pago API); no ads/returns endpoint shape verified from the official docs. Rate limits unverified (public-doc reports conflict: ~1000 req/hour per user vs 1500/min per seller).
- **Taobao** (checked 2026-11-10, registry-only) — Taobao Open Platform (TOP) SELLING-side seller APIs at open.taobao.com, NOT the Alibaba entry above (that entry is the Alibaba Open Platform incl. Taobao Global cross-border SUPPLY APIs for resellers). Formal gateway `https://eco.taobao.com/router/rest`, sandbox `https://gw.api.tbsandbox.com/router/rest`; AppKey/AppSecret + MD5/HMAC-MD5 signing + seller OAuth session. GATE (heaviest of any provider so far): a domestic Taobao store needs a mainland-China-registered company (business license, real office, Chinese bank account, Alipay merchant account, Chinese phone); a personal C-shop needs a mainland resident ID card — foreign individuals/companies cannot open a store directly (Tmall Global or a Chinese partner/TP is the alternate route). Item APIs verified in the TOP library: schema-based publish (`alibaba.item.publish.submit`), `taobao.items.onsale.get`, `taobao.items.inventory.get`, `taobao.item.update.listing/delisting`; stock `taobao.item.quantity.update` / `taobao.skus.quantity.update` + WLB batch query; price `taobao.item.sku.price.update`; orders `taobao.trades.sold.get` / `taobao.trade.get` (sold trades cover only the last 3 months). Ads `not_supported`: no TOP ads API — ads run through Alimama's Wanxiangtai console (Zhitongche merged in Aug 2024), a separate store-login system. Settlement/returns `planned`: trade-amount reads exist (`taobao.trade.amount.get`, `taobao.trade.confirmfee.get`) but no payout/settlement API was verified, and no seller after-sales/refund endpoint was verified in the public docs read (only affiliate tbk-order and OpenMall refund APIs, which are not seller after-sales). Rate limits: platform states up to 10M calls/day across the API library; per-API/per-app call limits apply. No client module built — registry-only.

Capability states used at build time: `not_supported`, `planned`,
`sandbox`, `connected`, `verified`, `degraded`, `disconnected`.
No supplier is `connected` or `verified` today.

### CJ adapter — built 2026-11-10 (no wave number; "CJ adapter" delivery)
`packages/supplier/src/cj-provider.mjs` implements all 13 adapter
methods against CJ API 2.0 (`https://developers.cjdropshipping.com/api2.0/v1`,
API key → access token, `CJ-Access-Token` header, success = HTTP 200
AND code 200 or 0). Endpoints mapped: `listV2`, `query`,
`variant/query`, `stock/queryByVid`, `stock/getInventoryByPid`,
`freightCalculate`, `createOrderV2`, `sandbox/simulatePay`,
`getOrderDetail`, `deleteOrder`, `getAccessToken`,
`refreshAccessToken` (401 → refresh once, then retry once).
`createOrder` ALWAYS sends `isSandbox=1` (sandbox-only build;
live ordering is a separate, owner-authorized change) with
`payType=3` (create only; `payOrder` = sandbox `simulatePay`).
Money is integer minor units via decimal-string parsing; an
unpriced variant is skipped with a recorded reason, never priced 0.
`getBalance` and `openDispute` are explicit unsupported errors
(`supplier_balance_unsupported`, `supplier_dispute_unsupported`) —
no wallet/balance endpoint and no Ticket-API surface are documented
in API 2.0, so no balance or dispute is ever fabricated.
Verified against MOCKED CJ responses only (20/20 supplier-package
tests green: 15 CJ + 5 adapter). Live sandbox verification is
BLOCKED_EXTERNAL on the owner: a CJ account API key. No migration;
state total 841, migrations 74, jobs 35 unchanged.

### Walmart client — built 2026-11-10 (no wave number; "Walmart" delivery)
`packages/commerce-core/src/marketplace-walmart.mjs` implements the
Walmart Marketplace API v3 (OAuth 2.0 client credentials,
`POST /v3/token`, 15-min access token, one 401 re-exchange;
`WM_SEC.ACCESS_TOKEN` / `WM_SVC.NAME` / `WM_QOS.CORRELATION_ID`
headers; sandbox `https://sandbox.walmartapis.com`, production
`https://marketplace.walmartapis.com`). Sandbox-first by construction
(production refused without explicit `allowProduction: true`);
fail-closed without credentials (`walmart_not_configured`); injectable
fetch; integer minor units via decimal-string conversion; 429 surfaced
as `walmart_rate_limited` (never retried silently). Methods: health
(`GET /v3/utilities/apiStatus`), listItems, getItem, getInventory,
updateInventory, updatePrice, listOrders, getOrder, acknowledgeOrder,
shipOrder, refundOrder, listReturns, refundReturn, submitFeed,
getFeedStatus, getReconReport. Ads (SEM) and WFS deliberately NOT
covered. Rate limits (official guide, updated 2026-11-06): items
300/min, item detail 900/min, inventory 200/min, price 100/hour,
orders 5000/min, order writes 60/min each, returns 50/min, feeds
10/hour by type, recon 100/min, payment statement 15/min, SEM
5–10/min. No API for seller onboarding, payout initiation (reports
are read-only), standalone GET price, official client library, or
buyer messaging. Unverifiable without an account: per-endpoint sandbox
behaviour, exact per-seller rate limits, the full OpenAPI reference
(needs a signed-in portal), `currentPriceType` enum beyond
REDUCED/CLEARANCE, MLMQ order-line shapes (order-shipment/refund
bodies pass through verbatim). Verified against MOCKED Walmart
responses only (13/13 commerce-core tests green). Registry: Walmart
13th provider, 119 rows (17 × 7) cumulative; listing/inventory/
pricing/order/returns `sandbox`, ads/settlement `planned`; nothing
`connected`/`verified`. Live verification is BLOCKED_EXTERNAL on the
owner: approved Walmart Marketplace seller account + sandbox client
ID/secret from the Developer Portal. Demo: `~/workspace/walmart-demo/`
(DEMO-REPORT.md + evidence.json + demo.mjs, mocked, local test DB
`commerce_test_wm`). No migration; state total 841, migrations 74,
jobs 35 unchanged.

### Bonanza client — built 2026-11-10 (no wave number; "Bonanza" delivery)
`packages/commerce-core/src/marketplace-bonanza.mjs` implements the
Bonanza (Bonapitit) selling API (`https://api.bonanza.com/api_requests/standard_request`
+ `.../secure_request`, `X-BONANZLE-API-DEV-NAME` /
`X-BONANZLE-API-CERT-NAME` headers, JSON body named
`<Method>Request`, response named `<Method>Response`, `ack`
Success/Failure/Warning + `errorMessage`). Endpoints mapped:
`findItemsByKeywords` (searchResult.item, pagination 100/page, 100
pages, 10,000 max), `getSingleItem`, `getBoothItems` (boothId,
itemStatus for_sale default, 500/page; non-for_sale statuses need
the user token), `addFixedPriceItem` (title ≤80 chars, price USD
double, quantity, primaryCategory.categoryId; booth >40k items
queues the add), `updateInventory` (price + quantity, ≤99 items
synchronous), `getOrders` (seller/buyer role, 8 statuses),
`completeSale` (tracking number, carrier usps/ups/fedex/other,
shipped flag). Money is integer minor units via decimal-string
parsing; an item with no price is skipped with a recorded reason,
never priced 0; search results carry no quantity in the docs, so
they report quantity null (unknown), never 0. NO sandbox exists,
so the factory is READ-ONLY by default: `createListing` /
`updatePriceQuantity` / `completeSale` throw
`bonanza_live_write_not_authorized` unless constructed with
`allowLiveWrites: true` (explicit owner authorization only).
`getSettlement` / `createAd` / `openReturn` / `cancelOrder` are
explicit unsupported errors (no such endpoints in the reference
list — never faked). `reviseFixedPriceItem` / `endFixedPriceItem`
/ `getBoothStats` exist in the reference list but were NOT built:
their request shapes were not read from the docs pages verified
for this build — add only after reading their reference pages.
No published numeric rate limit found in the public docs (the
best-practices page says failed requests count against an
unpublished daily call quota); the client never retries a failed
request. Verified against MOCKED Bonanza responses only (14/14
commerce-core tests green, DB-free). Registry: Bonanza 14th
provider, 119 rows (17 × 7) cumulative; nothing `connected`/`verified`.
Live verification is BLOCKED_EXTERNAL on the owner: an approved
Bonanza developer account (apply at api.bonanza.com/accounts/new,
usually approved in 1–2 business days) + a seller-verified user
token. Demo: `~/workspace/bonanza-demo/` (DEMO-REPORT.md + evidence.json +
demo.mjs, mocked, local test DB `commerce_test_bonanza`). No
migration; state total 841, migrations 74, jobs 35 unchanged.

### Newegg client — built 2026-11-10 (no wave number; "Newegg" delivery)
`packages/commerce-core/src/marketplace-newegg.mjs` implements the
Newegg Marketplace API (Seller ID + `Authorization` API key +
`SecretKey` headers; base `https://api.newegg.com/marketplace/`).
Normalized (integer minor units, decimal-string money conversion):
`getInventory`, `getPrice`. Passthrough (URL + verb verified,
response field names not verified): `getOrderStatus`, `getOrderInfo`,
`shipOrder`, `getSettlementSummary`, `getRmaList`. Named-unsupported:
`createItem` (listing is feed-only) and `submitRma` (request shape
not verified from the docs read). NOT built: `updateInventory` /
`updatePrice` (endpoints exist, request bodies unverified) and the
Sponsored Ads client (separate surface, registry-only). No public
sandbox — SDK Simulation Mode is local-only and proves nothing live.
Verified against MOCKED Newegg responses only (12/12 commerce-core
tests green). Registry: Newegg 15th provider, 112 rows (16 × 7)
cumulative; all 7 capabilities `planned`; nothing `connected`/
`verified`. Live verification is BLOCKED_EXTERNAL on the owner:
approved Newegg Marketplace seller account + API keys (Seller ID +
Authorization key + Secret Key) via the Seller Portal or
datafeeds@newegg.com. Demo: `~/workspace/newegg-demo/`
(DEMO-REPORT.md + evidence.json + demo.mjs, mocked, local test DB
`commerce_test_newegg`). No migration; state total 841, migrations
74, jobs 35 unchanged.

### Mercado Libre (sales marketplace, LatAm only) — checked 2026-11-10 from public docs
- **What it is:** Latin America's largest marketplace (Mercado Libre /
  Mercado Livre). Selling API is REST + OAuth 2.0, base
  `https://api.mercadolibre.com`. Sites are country-specific:
  MLA Argentina (ARS), MLB Brazil (BRL), MLM Mexico (MXN),
  MLC Chile (CLP), MCO Colombia (COP), MPE Peru (PEN),
  MLU Uruguay (UYU). Money is integer minor units per currency.
- **Auth:** OAuth 2.0 Authorization Code flow. App created in the
  Mercado Libre DevCenter (client id + secret); seller authorizes
  the app; code exchanged at `POST /oauth/token` for an access
  token (6 hours) + refresh token (6 months). Every call sends
  `Authorization: Bearer <token>`. No granular scopes in the
  public docs — the app carries read/write; Mercado Ads needs an
  additional advertising scope + an active ads account.
- **Endpoints (documented public shapes, not live-verified):**
  listings `POST /items`, `PUT /items/{id}`, `GET /items/{id}`,
  `GET /users/{seller_id}/items/search`, `GET /sites/{site_id}/search?q=…`;
  orders `GET /orders/search?seller={seller_id}`,
  `GET /orders/{order_id}`; shipments `GET/PUT /shipments/{shipment_id}`;
  catalog `GET /products/*`; categories `GET /categories/{id}`;
  pictures `POST /pictures`; user `GET /users/me`. Stock and price
  are item fields (`available_quantity`, `price` + `currency_id`) —
  no separate inventory or pricing endpoint was verified.
  Webhooks/notifications exist (items, orders_v2, shipments,
  items_prices).
- **Rate limits (public-doc reports, unverified live):** ~1000
  requests/hour per user, lower burst limits; `X-RateLimit-*`
  headers; 429 means back off. (One secondary source claims 1500
  requests/minute per seller — conflicting; treat 1000/hour as the
  planning figure until a live response says otherwise.)
- **NO SANDBOX — test users only:** Mercado Libre publishes no
  sandbox host. Testing uses test users — real accounts on the
  production API (10 per app, ever, non-deletable; test listings
  must be titled "Test item - Do not offer"). Every call hits
  production.
- **App-validation gate:** a freshly created app can call
  `/users/me`, its own items and the catalog/product API, but
  `/items/{id}` and `/sites/{site}/search` return `403
  access_denied` until Mercado Libre validates the app.
- **What has NO API (verified in this pass):** no settlement/payout
  endpoint in the marketplace API — seller payouts run through
  Mercado Pago, a separate API (`api.mercadopago.com`) with its own
  app and credentials. No ads endpoint shape was verified from the
  official docs (Mercado Ads Product Ads campaign list/metrics
  surface is documented in API coverage only). No returns-specific
  endpoint shape was verified (claims/mediations + returns resources
  exist in API coverage only).
- **Registry status (honest):** all 7 capabilities `planned` —
  listing, inventory, pricing, order, ads, settlement, returns.
  Nothing is `sandbox` (there is no sandbox), `connected` or
  `verified`. A mocked read client exists
  (`packages/commerce-core/src/marketplace-mercadolibre.mjs`,
  mock-verified only) — it is not a live verification. Client
  methods: `getMe`, `listSellerItems`, `getItem`, `searchItems`,
  `getOrder`, `searchOrders`, `getShipment`, `updateItem`
  (price/stock PUT, mock-verified only — it edits a live listing
  on the real API). Named refusals, never fake data:
  `getAdsCampaigns`, `getSettlement`, `getReturns`, `createItem`.
  Verified against MOCKED Mercado Libre responses only (12/12
  commerce-core tests green). Registry: Mercado Libre 16th
  provider, 119 rows (17 × 7) cumulative.
- **Gate (BLOCKED_EXTERNAL):** live verification needs an
  owner-side LatAm Mercado Libre seller account + DevCenter app +
  app validation by Mercado Libre + OAuth token via vault ref.
  `POST /items` publishes a LIVE listing, so item creation is an
  owner-authorized live action, not a mocked-client method.
  Demo: `~/workspace/mercadolibre-demo/` (DEMO-REPORT.md +
  evidence.json + demo.mjs, mocked, local test DB
  `commerce_test_ml`). No migration; state total 841, migrations
  74, jobs 35 unchanged.
- **Unverifiable without an account:** exact rate-limit headers and
  quota per endpoint; the app-validation review criteria and
  turnaround; Mercado Ads endpoint shapes; claims/returns endpoint
  shapes; Mercado Pago settlement flow; per-site category attribute
  requirements for listing (must be fetched per category via
  `/categories/{id}` before posting).

### Banggood adapter — built 2026-11-10 (no wave number; "Banggood adapter" delivery)
`packages/supplier/src/banggood-provider.mjs` implements all 13 adapter
methods against the Banggood Open Platform v1 API (`https://api.banggood.com`,
AppId + AppSecret → `GET /getAccessToken`, 2-hour token, `access_token`
query parameter, success = code 0). Endpoints mapped: `getAccessToken`
(21020/21030 → re-exchange once, then retry once), `cgi-bin/category/info`
(GetCategoryList; the doc's own test link says `/category/getCategoryList`
— discrepancy noted, production path used), `product/getProductList`
(search by sub-category only, 20/page max — there is NO keyword search,
so `searchProducts` without a `categoryId` refuses with
`supplier_banggood_search_needs_category`), `product/getProductInfo`
(detail + POA variants + warehouse prices), `product/getStocks`
(per-warehouse/per-POA stock), `product/getShipments` (freight; country
as the ISO English short name, lower case, via a mapping table —
unmapped codes refuse with `supplier_banggood_country_unsupported`,
never guessed), `order/importOrder`, `order/getOrderInfo` (status +
resolves the Banggood `order_id` from a `sale_record_id`),
`order/getOrderHistory` (status history + track number),
`order/getTrackInfo` (tracking events).
`createOrder` goes ONLY to the test host `https://apibeta.banggood.com`
with `apiTest=1` (sandbox-only build; there is no sandbox flag — the
test host is Banggood's own documented test link, and whether a
test-host import can later be charged is UNVERIFIED, so `create_order`
stays CONTRACT_ONLY until an owner verifies it with a real approved
account). The idempotency key IS the partner-unique `sale_record_id`
(duplicate → 12062 → `supplier_order_unknown_effect`, reconcile via
`getOrderStatus`); every line is stock-checked first; missing shipping
fields (incl. postcode + telephone, which Banggood requires) refuse
with `supplier_order_field_missing` (never guessed). Imported orders
are UNPAID until the owner pays on banggood.com — `payOrder` throws
`supplier_payment_unsupported` (no payment API exists — never faked).
`getBalance`, `cancelOrder` and `openDispute` are explicit unsupported
errors (no documented endpoint for any of them). Money is integer
minor units via decimal-string parsing; variant price =
warehouse_price + poa_price in minor units; an unpriced variant is
skipped with a recorded reason, never priced 0. Verified against
MOCKED Banggood responses only (36/36 supplier-package tests green:
15 Banggood + 15 CJ + 6 adapter). Live verification is
BLOCKED_EXTERNAL on the owner: an approved Banggood dropship account
(VIP/Advanced/VVIP) + AppId/AppSecret + registered server IP.
Migration `0076_banggood_supplier.sql` (constraint-only: adds
'banggood' to the `suppliers.adapter` CHECK — without it
`registerSupplier("banggood")` fails at the DB with 23514; 0 new
machine rows); state total 841 unchanged, migrations 74 → 75,
jobs 35 unchanged.

### AliExpress adapter — built 2026-11-10 (no wave number; "AliExpress adapter" delivery)
`packages/supplier/src/aliexpress-provider.mjs` implements all 13 adapter
methods against the AliExpress Open Platform Dropshipping API
(`https://api-sg.aliexpress.com/sync`, App Key + App Secret + OAuth
access token, every call HMAC-MD5 signed, `sign_method=hmac`).
Endpoints mapped: `aliexpress.ds.text.search` (keyword search — an
empty query refuses with `supplier_aliexpress_search_needs_query`),
`aliexpress.ds.product.get` (detail + every SKU with price, options,
image and available stock), `aliexpress.ds.freight.query` (freight;
per product/SKU/country), `aliexpress.trade.ds.order.get` (order
status), `aliexpress.logistics.ds.trackinginfo.query` (tracking
events + tracking number). Auth: an aliexpress.com account + a
developer account + an app of the Drop Shipping type; the access
token is obtained by authorizing the app via `/auth/token/create`
and is refreshed once on a session error (refresh via
`/auth/token/refresh` — path UNVERIFIED, see below); without a
refresh token a session error refuses as re-authorize, never a
silent loop. Every call is a TOP-style signed form POST to the
`/sync` gateway (method + app_key + session + timestamp +
format=json + v=2.0 + sign_method=hmac + sign); the response
envelope is the TOP `{ "<method>_response": {...} }` or a plain
`{ result: {...} }` — any other shape refuses with
`supplier_aliexpress_error`, never guessed. App review typically
takes 1-3 business days; order APIs need additional business
verification; the DS Center requires passing a simulation test
before the app goes live (an approval step, NOT a callable
sandbox). Flow-rate upper limit quoted in the docs is 5000
(window unverified); the client throttles to 500 ms by default
(injectable, 0 in tests).
`createOrder` is CONTRACT_ONLY by construction: AliExpress
publishes NO sandbox host and NO sandbox order endpoint for the
Dropshipping API, so there is no safe target — it ALWAYS refuses
with `supplier_order_sandbox_unavailable` and NEVER calls the live
method `aliexpress.trade.buy.placeorder` (which is not wired in
this build). A refused createOrder issues no AliExpress call at
all. Live ordering is owner-authorized separate work behind a
verified_live `create_order` capability. `payOrder` throws
`supplier_payment_unsupported` (the DS API documents no standalone
pay endpoint — orders are paid through the AliExpress account;
never faked). `getBalance`, `cancelOrder` and `openDispute` are
explicit unsupported errors (no documented endpoint for any of
them in the verified DS surface). Money is integer minor units via
decimal-string parsing; variant price = `sku_price` in minor units
(there is no warehouse + POA formula — that is Banggood's); a
variant with no price is skipped as
`aliexpress_variant_no_price`, a variant whose stock is unknown as
`aliexpress_variant_stock_unknown` (recorded in
`adapter.skippedVariants`, never priced 0, never guessed).
`getAvailability` shipsFrom falls back to `"AliExpress"` (the
platform) when the DS response carries no ship-from country —
never a guessed country. Freight `delivery_time` "8-13" parses to
8; an unpriced freight option is skipped, never zero. UNVERIFIED
from the public docs (recorded in the adapter header, never
assumed): the exact `/sync` body encoding (form POST per the TOP
protocol is used; whether `/sync` wants JSON instead must be
confirmed live), the exact response envelope and DS field names
(the full API reference sits behind a developer-account login —
the adapter accepts the documented alias set), the
`/auth/token/refresh` path, the DS token lifetime, the EU gateway
(`api-eu.aliexpress.com`) as a DS host, and whether placeorder
needs extra per-order business verification. Verified against
MOCKED AliExpress responses only (54/54 supplier-package tests
green: 17 AliExpress + 15 Banggood + 15 CJ + 7 adapter). Live
verification is BLOCKED_EXTERNAL on the owner: an approved
AliExpress app of the Drop Shipping type + business verification +
OAuth token. Migration 0077 was pre-provisioned in the base
(constraint-only: adds 'aliexpress' and four more codes to the
`suppliers.adapter` CHECK; 0 new machine rows); state total 841
unchanged, migrations 76 unchanged, jobs 35 unchanged.

### Printify adapter — built 2026-11-10 (no wave number; "Printify adapter" delivery)
`packages/supplier/src/printify-provider.mjs` implements all 13 adapter
methods against the Printify REST API v1 (`https://api.printify.com/v1/`,
Personal Access Token -> `Authorization: Bearer` + required `User-Agent`,
scopes shops.read / catalog.read / products.read / orders.read /
orders.write / print_providers.read). Endpoints mapped: `GET /v1/shops.json`
(health), `GET /v1/shops/{shop}/products.json?page=&limit=` (search —
paginated list only, NO keyword search, so the query is a client-side
title filter on the fetched page), `GET
/v1/shops/{shop}/products/{id}.json` (detail + variants),
`GET /v1/catalog/blueprints/{bp}/print_providers/{pp}.json` (provider
location.country -> shipsFrom), `GET
/v1/catalog/blueprints/{bp}/print_providers/{pp}/shipping.json`
(handling_time {value, unit:"day"} -> freight days),
`POST /v1/shops/{shop}/orders/shipping.json` (freight quotes in cents per
shipping method), `POST /v1/shops/{shop}/orders.json` (createOrder;
external_id = idempotency key), `GET /v1/shops/{shop}/orders/{id}.json`
(status + tracking), `POST
/v1/shops/{shop}/orders/{id}/cancel.json` (on-hold / payment-not-received
only), `POST
/v1/shops/{shop}/orders/{id}/support-requests/refund` (dispute).
⚠️ NO SANDBOX: `sandboxOnly: false` — there is no sandbox host, flag or
test mode in the official reference (zero "sandbox" hits in 4,933 lines),
so a live createOrder is a REAL, PAID order charged to the merchant's
stored payment method. The adapter NEVER calls send_to_production (the
created order stays pending/on-hold for merchant review); a duplicate
external_id is a 409 / code 8503 whose response carries the existing
order id, which the adapter resolves and returns (idempotent); a network
failure after send is `supplier_order_unknown_effect` — reconcile by
listing orders and matching metadata.shop_order_id to the external_id
before retrying. Every line is availability-checked first (the
is_available BOOLEAN — POD has no stock count); an unavailable line
refuses with `supplier_out_of_stock` before any order is created.
`payOrder` throws `supplier_payment_unsupported` (no payment API —
orders charge the stored payment method at submission) and `getBalance`
throws `supplier_balance_unsupported` (no balance endpoint exists —
never faked). `openDispute` files a refund support request for the whole
order, mapping the free-text reason onto Printify's refund-reason enum
(image_quality / incorrect_item / shipping_issues /
stained_or_damaged_item / wrong_color_or_size / wrong_design); an
unmappable reason refuses with
`supplier_printify_dispute_reason_unsupported`, never guessed. Money is
integer minor units already in v1 (validated only, never converted);
variant price = fulfillment cost (`variant.cost`), never the retail
price (`variant.price`); an unpriced (no-cost) variant is skipped with a
recorded reason, never priced 0; a disabled variant is skipped as
`printify_variant_disabled`. Variant identity is
`productId|variantId|blueprintId|printProviderId` (all four are needed
to order, quote freight, resolve shipsFrom and handling days). Freight
days come from catalog handling_time; a missing/non-day handling time
refuses the quote (`supplier_freight_unavailable`), never guessed.
Verified against MOCKED Printify responses only (54/54 supplier-package
tests green: 17 Printify + 15 CJ + 15 Banggood + 7 adapter). Live
verification is BLOCKED_EXTERNAL on the owner: a real Printify account +
Personal Access Token + shop connection — and any live order test is a
REAL PAID order (never do it without the owner's explicit yes + budget).
No migration (migration 0036's `suppliers.adapter` CHECK already lists
'printify'); state total 841 unchanged, migrations 76, jobs 35 unchanged.

### Spocket adapter — built 2026-11-10 (no wave number; "Spocket adapter" delivery)
`packages/supplier/src/spocket-provider.mjs` implements all 13 adapter
methods against the Spocket Platform REST API (default base URL
`https://app.spocket.co/api/v1` — CONTESTED, see §1c; Bearer API key
on every call, `Authorization: Bearer <token>`; 401/403 →
`supplier_spocket_auth_error`). Endpoints mapped (all
third-party-attributed, UNVERIFIED — the official docs at
developers.spocket.co could not be fetched): `GET /products`
(search; keyword search IS supported, unlike Banggood; `search`,
`category`, `page`, `limit` params; total from `total_count`),
`GET /products/{id}` (detail + variants; variant identity is
`productId|variantId`, `-` for no variant), `GET /orders/{id}`
(status + tracking number/carrier). `createOrder` REFUSES with
`supplier_spocket_order_unverified` (CONTRACT_ONLY — Spocket
publishes NO sandbox/test mode, and the standalone order endpoint
shape is contested; a live Spocket order moves real money, so no
order is ever placed unverified; the idempotency key is still
validated first, and the refused call issues NO HTTP request).
`quoteFreight` throws `supplier_freight_unavailable` (no freight
endpoint — products carry processing time + supplier location,
not a priced quote; selling price in the demo is a 30% markup on
supplier cost only, freight NOT folded in). `getBalance`,
`payOrder`, `cancelOrder` and `openDispute` are explicit
unsupported errors (no documented endpoint for any of them).
Money is integer minor units via decimal-string parsing; an
unpriced variant is skipped with a recorded reason, never priced
0; a variant whose stock figure is missing is skipped as
`spocket_variant_stock_unknown` — never guessed. `getAvailability`
refuses when stock or ships-from is unknown (unknown, never
guessed). Verified against MOCKED Spocket responses only (18/18
Spocket tests + 7 adapter tests green; supplier package 55/55).
Live verification is BLOCKED_EXTERNAL on the owner: a paid
Spocket plan + API access (Harshal's decision; do NOT sign up
for anything). Migration `0077_supplier_adapters.sql`
(pre-provisioned in the base; constraint-only, adds 'spocket'
and four sibling codes to the `suppliers.adapter` CHECK; 0 new
machine rows); state total 841 unchanged, migrations 76,
jobs 35 unchanged.

### Doba adapter — built 2026-11-10 (no wave number; "Doba adapter" delivery)
`packages/supplier/src/doba-provider.mjs` implements all 13 adapter
methods against the Doba Retailer API v2.0 — with one honest
qualification that governs the whole delivery: Doba publishes NO
public endpoint reference (no docs site, no OpenAPI spec, no
public base URL, no public endpoint paths, no public sandbox —
verified by four search rounds, 2026-11-10). What IS verified from
official Doba material: the v2.0 API exists (doba.com storefront
guide, 2026-03-05 — "modern RESTful API", "custom webhooks,
real-time tracking updates, bespoke inventory management"), auth
is "industry-standard OAuth 2.0" with secure tokens, the dashboard
issues an API key + API secret, API access is a higher-plan
feature, and rate limits are 3 req/s / 5 req/s by tier. Every
endpoint path below is therefore the adapter's ASSUMED
conventional REST v2.0 shape, NOT a verified Doba path; the
adapter carries `pathsUnverified: true` and `contractOnly: true`,
and the factory REQUIRES `baseUrl` in options (confirm it from
the account's API documentation — never guessed). Auth: API key +
API secret → `POST /oauth/token` (client_credentials grant,
assumed) → Bearer token on every call (assumed, per the OAuth
2.0 description); 401 → re-exchange once, retry once; token
cached, refreshed 60 s early. Default throttle 334 ms (3 req/s,
the lowest documented tier; injectable, 0 in tests). Endpoints
mapped (all UNVERIFIED): `oauth/token`, `v2/categories` (health
probe), `v2/products` (search; keyword via an assumed `search`
parameter), `v2/products/{id}` (detail + variants with price
and stock inline), `v2/inventory` (per-variant stock +
warehouse), `v2/shipping/quotes` (freight), `v2/orders` (create),
`v2/orders/{id}` (status), `v2/orders/{id}/tracking` (events),
`v2/orders/{id}/cancel`. `createOrder` is CONTRACT_ONLY: there
is NO documented Doba sandbox (no sandbox flag like CJ's
`isSandbox=1`, no test host like Banggood's apibeta), so
`sandboxOnly` is false and the capability stays unverified until
a live account verifies the order path and the live behaviour;
the gate refuses it in production until then. The idempotency
key IS the partner-unique order `reference`; every line is
stock-checked first; missing shipping fields (incl. postcode +
telephone) refuse with `supplier_order_field_missing` (never
guessed). A network failure after send returns
`supplier_order_unknown_effect` — reconcile via `getOrderStatus`
before retrying, never auto-retry. `payOrder` throws
`supplier_payment_unsupported` (no payment endpoint in any
public Doba API material — orders are paid through the Doba
account, never faked); `getBalance` and `openDispute` are
explicit unsupported errors (no documented endpoint for either).
Money is integer minor units via decimal-string parsing; a
variant with no price or unknown stock is skipped with a
recorded reason (`doba_variant_no_price` /
`doba_variant_stock_unknown`), never priced 0, never guessed.
Variant identity is `productId|sku`. Verified against MOCKED
Doba responses only (16 Doba tests + 7 adapter tests green in
the supplier package). Live verification is BLOCKED_EXTERNAL on
the owner: a Doba account on a plan with Retailer API access +
API key/secret + the account's API documentation (base URL and
endpoint paths). NO migration: 'doba' was already in the
`suppliers.adapter` CHECK (migration 0036) — the demo proved
`registerSupplier("doba")` works with no migration; state total
841 unchanged, migrations 76, jobs 35 unchanged.

### Wholesale2B adapter — built 2026-11-10 (no wave number; "Wholesale2B adapter" delivery)

`packages/supplier/src/wholesale2b-provider.mjs` implements all 13 adapter
methods against the Wholesale2B API — with one decisive caveat: Wholesale2B
publishes NO public endpoint reference, so every wire detail is an
UNVERIFIED conventional REST guess (base URL `https://api.wholesale2b.com`,
`Authorization: Bearer <apiKey>`, paths `/v1/products`,
`/v1/products/{id}/variants`, `/v1/inventory`, `/v1/orders`,
`/v1/orders/{id}`, `/v1/orders/{id}/cancel`, `/v1/orders/{id}/returns`),
flagged in the file header and overridable via `baseUrl`/`authScheme`
options so live verification can correct them without a rewrite. The
adapter builds only with an `apiKey` passed via options and throws
`supplier_adapter_not_configured` without one. `searchProducts` supports
keyword search (optional `categoryId` filter); `getVariants` maps the
flat USD price per variant; `getAvailability` reads `/v1/inventory`
(`shipsFrom` names the fulfilling supplier); `createOrder` posts
`/v1/orders`, idempotent on the `client_reference` key, stock-checked
first (out-of-stock refused before any order), network failure after
send reports `supplier_order_unknown_effect` for reconciliation via
`getOrderStatus`; `getTracking` reads the tracking fields off the order
payload (the official page says tracking comes via webhooks — if the
live API carries no such fields, tracking is webhook-only and the
method must be reworked); `cancelOrder`/`openDispute` use the claimed
cancel/returns paths, both UNVERIFIED. `quoteFreight` throws
`supplier_freight_unsupported`, `getBalance` throws
`supplier_balance_unsupported`, `payOrder` throws
`supplier_payment_unsupported` — no such endpoints are documented,
never faked. NO sandbox exists in the public docs, so the adapter is
NOT sandbox-only (`sandboxOnly: false`, `contractOnly: true`):
`createOrder` is CONTRACT_ONLY and the capability gate refuses it until
verified; there is no sandbox in which to verify it, so live
verification needs a real paid order (owner decision). Money is integer
minor units via decimal-string parsing; an unpriced or stock-unknown
variant is skipped with a recorded reason, never priced 0. Verified
against MOCKED Wholesale2B responses only (53/53 supplier-package
tests green: 16 Wholesale2B + 15 Banggood + 15 CJ + 7 adapter).
Live verification is BLOCKED_EXTERNAL on the owner: the paid
Wholesale2B plan ($99.99/mo, Download Product Data) + API credentials
and endpoint docs from the dashboard. Migration 0077 was
pre-provisioned (constraint-only: adds 'wholesale2b' — with
'aliexpress', 'spocket', 'buy2bee', 'topdawg' — to the
`suppliers.adapter` CHECK; 0 new machine rows); state total 841
unchanged, migrations 76, jobs 35 unchanged. Demo:
`~/workspace/wholesale2b-demo/` on `commerce_test_wholesale2b` —
STOPPED_AT_QA_GATE (store `configured`, QA 7/8, `offers` fails because
`create_order` is unverified), freight recorded unknown.

### Buy2Bee adapter — built 2026-11-10 (no wave number; "Buy2Bee adapter" delivery)
`packages/supplier/src/buy2bee-provider.mjs` implements all 13 adapter
methods against a PROVISIONAL Buy2Bee REST shape (`https://api.buy2bee.com`,
`Authorization: Bearer <apiKey>` — BOTH UNVERIFIED: Buy2Bee publishes no
public API docs, so every path in the provider is provisional and flagged
in its header; correct against the account-issued docs at live
verification). Endpoints mapped (provisional): `GET /api/v1/categories`
(health probe), `GET /api/v1/products` (keyword + category search),
`GET /api/v1/products/{id}` (detail), `GET /api/v1/products/{id}/variants`
(size variants + per-variant USD price + stock),
`GET /api/v1/products/{id}/stock` (per-variant stock),
`GET /api/v1/shipping/rates` (freight; country as ISO code, "3-6 business
days" parses to 3, unpriced/undated options skipped, never zero),
`POST /api/v1/orders` (sandbox host ONLY), `GET /api/v1/orders/{id}`
(status), `GET /api/v1/orders/{id}/tracking` (events + tracking number).
`createOrder` has NO live path: without an explicitly supplied
`sandboxBaseUrl` it refuses with
`supplier_buy2bee_create_order_unverified` (CONTRACT_ONLY — Buy2Bee has
no documented sandbox; the refusal issues NO http call at all); with a
sandbox host it posts there only, is idempotent on the `client_reference`
key, and stock-checks every line first (out-of-stock refused before any
order). A transport failure after send is `supplier_order_unknown_effect`
(reconcile via `getOrderStatus`, never auto-retry). `payOrder`,
`getBalance`, `cancelOrder` and `openDispute` are explicit unsupported
errors (no documented endpoint for any of them — payment is an
account/website step, reported as PayPal / credit card). Money is integer
minor units via decimal-string parsing; an unpriced variant is skipped
with a recorded reason, never priced 0; unknown stock refuses, never
guessed. Luxury-only scope is recorded in the adapter header and in
these docs — never presented as a general supplier. Verified against
MOCKED Buy2Bee responses only (supplier-package tests green:
17 Buy2Bee + 7 adapter = 24/24 combined run, DB-free). Live
verification is BLOCKED_EXTERNAL on the owner: a paid Buy2Bee plan
(~$199/mo API plan, reported) + API access + the account-issued API
docs (to correct every provisional path, host and auth scheme) + a
verified sandbox host. Migration `0077_supplier_adapters.sql`
(pre-provisioned: adds 'buy2bee' — with 'aliexpress', 'spocket',
'wholesale2b', 'topdawg' — to the `suppliers.adapter` CHECK; 0 new
machine rows); state total 841 unchanged, migrations 76, jobs 35
unchanged.

### TopDawg adapter — built 2026-11-10 (no wave number; "TopDawg adapter" delivery)
`packages/supplier/src/topdawg-provider.mjs` implements all 13 adapter
methods against the TopDawg Dropshipping API — with one structural
difference from CJ/Banggood: TopDawg publishes NO public endpoint
documentation (verified 2026-11-10: official pages read in full plus
a site-wide search returning no developer docs), so the adapter
ships with NO endpoint map, NO base URL and NO auth scheme. The
eight map-driven methods (`health`, `searchProducts`, `getProduct`,
`getVariants`, `getAvailability`, `createOrder`, `getOrderStatus`,
`getTracking`) refuse with `supplier_topdawg_api_undocumented` —
and make ZERO HTTP calls — until the caller supplies a verified
endpoint map (`baseUrl` + `endpoints` + `authScheme`) from the
Premier-member API docs; the map is the ONLY unverified piece.
`quoteFreight`, `getBalance`, `payOrder`, `cancelOrder` and
`openDispute` refuse unconditionally with the same code: no
freight-quote, balance, payment, cancel or dispute endpoint is
documented in any public source (TopDawg covers shipping via
prepaid labels; orders are paid through the retailer's TopDawg
account — exact mechanism unverified). Auth is a Premier-member
API token (valid at most 1 year, rotate annually — Privacy
Policy 2025-08-01), passed via options; without it the factory
throws fail-closed `supplier_adapter_not_configured` (adapters
never read env/vault). Money is integer minor units via
decimal-string parsing; a variant with no price or unknown stock
is skipped with a recorded reason, never priced 0. `createOrder`
is CONTRACT_ONLY — no TopDawg sandbox is published — idempotent
on the key, stock-checked first (out-of-stock refused before any
order), and a transport failure after send is
`supplier_order_unknown_effect` (reconcile in the TopDawg
dashboard; no API reconciliation path is documented). The test
endpoint map (`TOPDAWG_TEST_ENDPOINTS`, `/__test__/...` paths on
the reserved `.invalid` host `https://topdawg.test.invalid`) is a
TEST FIXTURE ONLY — it proves the adapter's HTTP plumbing, money
math, variant building, idempotency and unknown-effect handling
against mocked responses; it is NOT TopDawg's real API and must
be replaced with the verified map before any live call. Verified
against MOCKED responses only (supplier-package tests green —
see §3a for counts). Live verification is BLOCKED_EXTERNAL on
the owner: a Premier TopDawg membership ($199.99/mo monthly,
$139.99/mo billed annually, per integration) + API access + the
endpoint map from the Premier-member API docs. Migration
`0077_supplier_adapters.sql` was PRE-PROVISIONED in the base
(constraint-only: adds 'topdawg' — with 'aliexpress', 'spocket',
'wholesale2b', 'buy2bee' — to the `suppliers.adapter` CHECK; 0 new
machine rows); state total 841 unchanged, migrations 76 in the
setup list, jobs 35 unchanged. No migration was created by this
delivery.

## Other integrations
| Integration | Status |
|---|---|
| GitHub (repo + CI) | VERIFIED — private repo, CI green through P3-03 |
| Google Cloud (deploy target) | NOT_STARTED — no staging/prod provisioned |
| Email provider (transactional / journeys) | NOT_STARTED |
| Ads (Google / Meta / TikTok / Pinterest) | NOT_STARTED (P7) |
| Analytics (Search Console, feeds) | NOT_STARTED (P5) |
| ChatGPT plugin (Amazon Seller — separate project) | Live, separate repo — NOT part of this platform |

## Provider gates (detail)
See `PROVIDER_GATES.md` for the per-provider authorization rules
(OAuth/PKCE > API token > MCP > B2B EDI/SFTP > authorized feed >
permitted browser assist; never bypass CAPTCHA/OTP/2FA/anti-bot).
