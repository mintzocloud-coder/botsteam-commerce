# DATABASE_SCHEMA.md — Autonomous Commerce V2

Source: Master Spec §24. Status: 2026-11-07 (P3-03 TESTED, 61 tables,
migrations 0001–0020). The migration files are the schema of record;
`packages/commerce-core/src/schema.mjs` is the Drizzle mirror. RLS is
ENABLED + FORCED on tenant tables unless noted.

## Tables by domain
- **Tenant / store:** organizations, organization_members, brands,
  stores, domains (RLS enabled, NOT forced — P2-01 resolver),
  merchants.
- **Catalog:** suppliers, supplier_products, products, product_variants,
  product_options, product_option_values, variant_option_values,
  supplier_offers. (Categories/collections land in 0021 — Phase 1
  slice 1.)
- **Checkout:** carts, cart_items, price_quotes (IMMUTABLE), checkout_sessions,
  checkout_lines.
- **Orders / payments:** merchant_orders, merchant_order_lines,
  payment_intents, payment_events (+applied/apply_error, P3-03),
  payment_intent_refs (RLS enabled, NOT forced — P3-03/ADR-008),
  refunds, return_requests, fulfillments, tracking_events,
  supplier_purchases.
- **Money:** fx_rates, ledger_journals, ledger_accounts, ledger_entries
  (double-entry per currency enforced at COMMIT, append-only).
- **Pricing (P3-02):** shipping_rules, tax_rules, checkout_price_quotes.
- **Access:** customers, customer_addresses, customer_sessions (not
  forced), owner_roles, role_permissions, role_assignments,
  owner_sessions (not forced).
- **Governance:** policies, policy_decisions, budgets,
  budget_reservations, kill_switches, provider_credentials (vault://
  refs only), provider_error_map (global, app SELECT-only).
- **Journal / trace:** audit_events, inbox_messages, outbox_messages,
  trace_events, state_transitions (88 rows, table-driven machines).
- **Storefront:** themes, pages, page_blocks, redirects, site_revisions,
  store_flags.

## Invariants (enforced in DB, not just code)
- Payment intent amount/currency must equal the order total; one active
  intent per order; cumulative refunds ≤ order total.
- Order lines immutable; payment/tracking events append-only; ledger
  entries append-only; price quotes immutable.
- State machines guard INSERTs too (an intent is born 'created', a
  fulfillment 'pending', a refund 'pending' — walk, don't jump).
- Sequences survive table drops — `setupTestDb` drops
  `order_number_seq` explicitly.
- `payment_intent_refs` is maintained by trigger (INSERT or UPDATE OF
  provider_intent_id); a NULL ref creates no row; a changed ref
  retires the old row.

## Spec §24 gaps (not yet tables)
Category/Collection (slice 1), ProductMedia, ProductAttribute,
StockReservation, SupplierProductMapping, SupplierStockSnapshot,
SupplierPriceSnapshot, Wishlist, Shipment, Package, ExchangeRequest,
Dispute, Invoice, Promotion, Coupon, DiscountAllocation,
BundleDefinition, BundleComponent, OfferEligibility, Recommendation,
GiftCard, StoreCredit, LoyaltyAccount, Referral, Subscription,
Campaign, AttributionEvent, Experiment, BlogPost, SEOOverride,
SearchQueryAnalytics, MetricDefinition, Expense, Agent, AgentTask,
AgentPlan, AIRecommendation, ApprovalRequest, ActionExecution,
AutomationWorkflow, AutomationRun, Notification, SupportTicket,
CustomerConsent, NavigationMenu, PolicyVersion, Asset. Each lands with
its own migration + RLS + tests, in the phase that needs it.
