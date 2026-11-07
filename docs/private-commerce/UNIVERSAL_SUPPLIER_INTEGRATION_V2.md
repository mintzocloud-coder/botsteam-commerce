# Universal Supplier Integration — V2 Owner Mandate
Date: 2026-11-07. Status: **Specification only; not a live connector.**

## New non-negotiable direction
The private AI Commerce OS must not be CJ-specific. The owner will add an arbitrary number of dropshipping provider URLs and account authorizations. Build a **provider-independent supplier integration architecture** that works with the first-party custom storefront, catalog, checkout and internal order engine. Shopify, WooCommerce, Wix, AutoDS and other ecommerce platforms must never become required storefront dependencies.

### Supported connection mechanisms, prioritized
1. Provider's documented official REST/GraphQL API with account OAuth 2.x/PKCE.
2. Documented API key/PAT/access-token integration with least-privilege scopes and a secrets vault.
3. Published remote MCP server, after verified account entitlement, compatible authorization and confirmation boundaries.
4. Business-account EDI/SFTP/XML/CSV/JSON feed and supplier-authorized order transport under a direct agreement.
5. Explicitly permitted isolated website-account browser assistance with owner's account consent, authenticated session security and full audit.
6. Manual supplier purchase/fulfillment queue when no lawful unattended ordering/payment interface exists.

**Never infer API order-write access from website login alone.** Do not bypass CAPTCHA, OTP, anti-bot rules, developer eligibility, vendor confirmation, merchant restrictions or terms. No AI access to raw credentials or stored card numbers. If an account only allows product read, mark 'read-only' and do not represent fully automated fulfillment.

### Initial provider research targets
| Provider | Integration leads / critical gate |
| --- | --- |
| CJdropshipping | Official API V2; product/order/payment/tracking, account sandbox |
| Doba | Official Retailer API, catalog, purchase orders, logistics; plan-dependent |
| Printful | Private token / OAuth documented API, POD orders and tracking |
| Printify | Custom API token; account/shop and order/billing workflow |
| BigBuy | Official API guide, paid access and shipping/order routes |
| HyperSKU | Official Open API for custom store; support onboarding |
| EPROLO | Official API requested through account support |
| Zendrop | Remote MCP/OAuth; account approval and built-in fulfillment confirmation respected |
| DSers | Remote MCP currently requires Shopify or Wix connection; incompatible as core custom-store supplier until proven otherwise |
| AutoDS | Advertises API; external developer credentials and direct independent store compatibility unverified |
| AliExpress | Old Dropshipping API documentation deprecated; require current documented replacement and approved account |
| Syncee, Spocket, Modalyst, Wholesale2B, Inventory Source, Dropified | Research permission, API/EDI/feed and store-independent account support; do not invent endpoints |
| Supplier-provided URL (any region) | Discover allowed API/EDI/feed/browser options and report read/order/payment/tracking capabilities separately |

### Adapter conformance contract
Each supplier implements a versioned `SupplierAdapterV2` with account-scoped capabilities for catalog/search, product/variant, stock, freight/landed quote, order preview/create, payment, order read/reconcile, tracking, cancellation, return, dispute and webhook verification. Every method is optional based on independently verified provider/account scopes. Record `documented_unverified`, `verified_sandbox`, `verified_live`, `blocked_entitlement`, `unsupported` explicitly.

Provider profiles must store authentication scheme, API URL/version, quota/fees, supported countries, source warehouses, legal/product restrictions, verified scope, account/secret references, status and next owner action. Capture consent and revocation. Per-provider and per-store budget caps are independent. Money actions require signed customer payment capture, fresh quote/stock, correct product/variant, permitted country/merchant and an auditable purchase policy.

### Multi-supplier sourcing and purchase
- AI CEO compares price, stock, shipping/handling, customs, tax, FX, return/chargeback risk, packaging and delivery reliability by product **and target country**. It selects the best *eligible* supplier, not simply cheapest.
- Product identity is validated by variant attributes/rights, never name-match only; maintain exact offer→variant→provider IDs.
- Supplier may debit at createOrder, require a separate payment, invoice credit or manual checkout. Declare actual payment effect boundary and reconcile independently.
- Use merchant-order-line-group + provider/account external reference for idempotency. On unknown supplier response, look up original provider order before retrying or choosing another supplier.
- Support multi-supplier split shipments and per-line tracking/returns/refunds with accurate customer updates and actual per-order contribution profit.
- A provider outage is not a reason to falsely mark an order shipped or to purchase from an unauthorized alternative.

### Owner UI
Add supplier by URL, authorization wizard, consent scopes, connected accounts, capability grid, verified cost/quote history, product comparison, supplier selection explanations, fulfillment queue, wallet/credit limits, tracking status, returns/disputes, per-provider fees and failure/reconnect. All UI uses real records; unknown/blocked is never shown as zero or success.

### Release criteria
1. No Shopify/WooCommerce/AutoDS requirement in storefront/backend.
2. Two independent supplier adapters have verified provider-backed probes; one legitimate sandbox/test purchase or equivalent approved no-charge order path.
3. Real owner-selected provider account scopes and vendor order/payment restrictions are visible.
4. No duplicate supplier payment when provider response times out or provider changes.
5. Cross-store isolation of customer addresses, credentials, budgets and order refs.
6. Automatic purchase remains disabled for accounts that require interactive vendor confirmation or have no approved write access.
7. Test broken login/expired OAuth, provider permission revoke, stale stock, freight drift, refunds and split shipments.

This file complements `docs/private-commerce/PRIVATE_AUTONOMOUS_COMMERCE_PRD.md`. The full standalone Muse brief supplied by the owner is **`BOTSTEAM_MUSE_AUTONOMOUS_COMMERCE_MASTER_PLAN_V2_MULTI_SUPPLIER.md`**, which supersedes any older CJ-only task sequencing. This addendum makes that decision visible in the repository; it does not claim any actual supplier integration has been built.
