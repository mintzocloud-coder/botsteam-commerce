# DATABASE_SCHEMA.md — Autonomous Commerce V2

Source: Master Spec §24. Status: 2026-11-08 (Wave 0066:
**66 migrations, state total 672, 299 tables**).
**CORRECTED 2026-11-08: the 7 Nov snapshot (61 tables,
migrations 0001–0020, state total 222) was stale.**

The migration files are the schema of record
(`packages/commerce-core/migrations/0001…0066`); `ALL_TABLES` in
`packages/commerce-core/src/db-setup.mjs` (299 entries) is the
table inventory of record — `setupTestDb` drops exactly those
tables. RLS is ENABLED + FORCED on tenant tables unless noted.
`packages/commerce-core/src/schema.mjs` is the Drizzle mirror.

## Migration map

| Range | Content |
|---|---|
| 0001–0012 | P0–P1 core: org/store, products, checkout, orders, journal, ledger, access, policy, budget, vault, owner sessions, trace |
| 0013–0017 | Phase 2: domains, theme, checkout, redirects, revisions |
| 0018–0020 | P3: payment states, pricing, webhook inbox |
| 0021–0025 | Phase 1 slices / Phase 2: collections, shell, promotions, blog, reviews |
| 0026–0035 | Phase 6 A–I + P3-07/08 + supplier capabilities + P5 analytics foundation |
| 0036 | Supplier adapter framework + capability matrix |
| 0037–0047 | P5 analytics, Phase 4 AI Business Manager v1/v2/v2.1/v2.2, Twin, Excel import, Self-Evaluation, QA & Recovery, Financial Truth |
| 0048–0050 | Multi-Store Engine (core + parts 2–3) |
| 0051–0053 | Commerce Models: B2B core, D2C extensions, multi-vendor / reseller / affiliate / gifting / omnichannel |
| 0054–0057 | Strategy Engine, UX delight, P1/P2 growth engines |
| 0058 | Agentic Commerce (UCP/ACP) |
| 0059 | Ads Hub (30-provider registry) |
| 0060 | Storefront must-haves, notifications, scheduler, RBAC |
| 0061 | BI Wave 1 |
| 0062–0063 | CX reliability, CX experience |
| 0064 | Advanced modules (PIM, merchandising, SaaS billing, API keys, signup/KYC, partner portal) |
| 0065 | BI Wave 2 |
| 0066 | Reliability + Security + Docs (18 tables, 44 machine rows, state 628 → 672) |

## Wave 0066 tables (18)

`reliability_slos`, `reliability_slo_measurements`,
`reliability_slo_breaches`, `reliability_alert_routes`,
`reliability_drills`, `reliability_cdn_configs`,
`reliability_cdn_invalidations`, `reliability_mfa_enrollments`,
`reliability_rate_limit_buckets`, `reliability_rate_limit_blocks`,
`reliability_dsar_requests`, `reliability_consent_records`,
`reliability_cmp_configs`, `reliability_retention_policies`,
`reliability_retention_runs`, `reliability_a11y_findings`,
`reliability_search_analytics`, `reliability_dlq_messages`.
Plus ALTERs: `products.search_vector` (tsvector) + GIN index +
trigger (name A, slug B, description C, brand D,
`pim_attribute_values` D); scheduler job CHECKs widened for the
five new jobs (`slo_evaluate`, `ops_alerting_scan`,
`dr_restore_drill`, `outbox_relay`, `retention_enforce`).

## Tables by domain (299, from `ALL_TABLES`)

- **Tenant / store:** organizations, organization_members, brands,
  stores, domains (RLS enabled, NOT forced — P2-01 resolver),
  merchants, store_niches, store_brand_kits, store_pages,
  library_themes, store_theme_assignments, store_domain_status,
  store_psp_configs, store_seo_checks, store_policies,
  store_qa_runs, store_marketing_budgets, store_isolation_probes,
  store_locales.
- **Catalog:** suppliers, supplier_products, products,
  product_variants, product_options, product_option_values,
  variant_option_values, supplier_offers, supplier_capabilities,
  collections, collection_products, product_media, inventory_records.
- **PIM / merchandising (0064):** pim_taxonomy_nodes,
  pim_attribute_sets, pim_attributes, pim_attribute_values,
  pim_enrichments, pim_bulk_edits, pim_channel_mappings,
  merch_rules, merch_featured_collections.
- **Checkout:** carts, cart_items, price_quotes (IMMUTABLE),
  checkout_sessions, checkout_lines, checkout_price_quotes.
- **Orders / payments:** merchant_orders, merchant_order_lines,
  payment_intents, payment_events (+applied/apply_error, P3-03),
  payment_intent_refs (RLS enabled, NOT forced — P3-03/ADR-008),
  refunds, return_requests, return_request_lines, fulfillments,
  tracking_events, supplier_purchases, chargebacks.
- **Money:** fx_rates, ledger_journals, ledger_accounts,
  ledger_entries (double-entry per currency enforced at COMMIT,
  append-only), settlement_batches, settlement_lines.
- **Pricing:** shipping_rules, tax_rules.
- **Access:** customers, customer_addresses, customer_sessions
  (not forced), owner_roles, role_permissions, role_assignments,
  owner_sessions (not forced), api_keys, api_key_usage_daily.
- **Governance:** policies, policy_decisions, budgets,
  budget_reservations, kill_switches, provider_credentials
  (vault:// refs only), provider_error_map (global, app
  SELECT-only).
- **Journal / trace:** audit_events, inbox_messages,
  outbox_messages, trace_events, state_transitions (672 rows,
  table-driven machines).
- **Storefront:** themes, pages, page_blocks, redirects,
  site_revisions, store_flags, announcements, wishlist_items,
  posts, reviews, seo_overrides, ux_compare_lists,
  ux_compare_items, ux_quiz_sessions, ux_product_videos.
- **Promotions / D2C:** promotions, promotion_rules,
  promotion_usages, d2c_recommendations,
  d2c_recommendation_events, d2c_bundles, d2c_subscriptions,
  d2c_subscription_orders, d2c_price_rules, d2c_price_changes.
- **B2B (0051):** b2b_companies, b2b_company_contacts,
  b2b_price_lists, b2b_price_list_items, b2b_rfqs,
  b2b_quotations, b2b_purchase_orders, b2b_sales_agents,
  b2b_agent_companies, b2b_agent_activities, b2b_commissions.
- **Multi-vendor / reseller / affiliate / gifting (0053):**
  mv_vendors, mv_vendor_offers, mv_vendor_commissions,
  mv_resellers, mv_reseller_price_lists, mv_reseller_orders,
  mv_affiliates, mv_affiliate_clicks, mv_affiliate_orders,
  mv_po_fulfilments, mv_gift_orders, mv_gift_recipients,
  mv_order_channels.
- **Strategy / growth:** strategy_evaluations,
  strategy_model_scores, p1_competitors, p1_competitor_prices,
  p1_price_events, p1_demand_forecasts, p1_stockout_warnings,
  p1_negotiations, p1_negotiation_steps, p1_creatives,
  p1_creative_variants, p1_creative_results, p1_clv_cohorts,
  p1_churn_signals, p1_allocations, p1_store_scores,
  p2_brand_checks, p2_supplier_quality, p2_profit_opportunities,
  p2_profit_allocations, p2_lab_scenarios, p2_tenants,
  p2_tenant_limits, p2_billing_events, competitors,
  competitor_reports, competitor_prices, competitor_products,
  translations, product_size_charts, size_chart_rows, size_charts,
  invoices, voice_assets, ai_contents, ai_jobs.
- **AI Business Manager:** ai_agents, ai_policies,
  ai_opportunities, ai_action_plans, ai_executions, ai_approvals,
  ai_financial_snapshots, ai_alerts, ai_budget_checks,
  ai_cashflow_snapshots, ai_decisions, ai_events,
  ai_experiment_outcomes, ai_experiments, ai_incidents,
  ai_integrations, ai_launch_flows, ai_memories, ai_predictions,
  ai_probes, ai_recoveries, ai_rule_weights, ai_simulations,
  ai_workflows, ai_daily_truth, ai_supplier_truth,
  ai_reconciliation_runs, custom_reports.
- **Analytics:** analytics_facts, order_margins,
  metric_definitions, ad_campaigns, ad_metrics, ad_recommendations.
- **Ads Hub (0059):** ads_hub_provider_configs,
  ads_hub_permissions, ads_hub_feeds, ads_hub_feed_generations,
  ads_hub_tracking, ads_hub_clicks, ads_hub_attributions,
  ads_hub_optimizations, ads_hub_alerts, ads_hub_rate_limits.
- **Agentic (0058 + AP2/A2A/MCP):** agentic_gateway_configs,
  agentic_agent_sessions, agentic_checkout_sessions,
  agentic_delegated_tokens, agentic_order_webhooks,
  agentic_discovery_events, agentic_protocols,
  agentic_protocol_sessions, agentic_protocol_events.
- **Notifications / scheduler (0060):** notifications,
  notification_providers, scheduler_runs, scheduler_jobs
  (19 jobs in `SCHEDULER_JOBS` + 5 new 0066 jobs in the widened
  CHECKs: `slo_evaluate`, `ops_alerting_scan`,
  `dr_restore_drill`, `outbox_relay`, `retention_enforce`).
- **BI Wave 1/2 (0061/0065):** bi_profit_leaks,
  bi_leak_thresholds, bi_catalog_scores, bi_supplier_risk_scores,
  bi_health_scores, bi_kpi_thresholds, bi_kpi_breaches,
  bi_lifecycle_stages, bi_lifecycle_actions, bi_review_sentiment,
  bi_sentiment_scores, bi_incubator_ideas, bi_incubator_gates,
  bi_trend_signals, bi_market_rankings, bi_price_experiments,
  bi_portfolio_budgets, bi_portfolio_allocations,
  bi_return_recommendations.
- **CX (0062/0063):** cx_return_reasons, cx_supplier_disputes,
  cx_dispute_evidence, cx_delivery_promises, cx_transit_estimates,
  cx_duty_rates, cx_fraud_rules, cx_fraud_reviews,
  cx_dunning_attempts, loyalty_programs, loyalty_accounts,
  loyalty_ledger, gift_cards, gift_card_transactions,
  store_credit_ledger, referrals, visual_search_queries,
  retention_events, size_fit_profiles, size_exchanges, creators,
  creator_content, creator_payout_statements.
- **SaaS / signup / marketplace (0064):** saas_subscriptions,
  saas_invoices, saas_usage_daily, saas_kyc_cases,
  merchant_signups, partner_sessions, app_listings.
- **Imports:** import_jobs, import_job_rows.
- **Reliability (0066):** the 18 tables listed above.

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
- Retention: `reliability_retention_policies.enabled` defaults FALSE —
  no class is ever deleted without an explicit owner-set policy.
  Orders are never deleted by retention (`orders_pii` only anonymizes).

## Spec §24 gaps — CLOSED since 7 Nov (verified against ALL_TABLES)

Category/Collection, ProductMedia, Wishlist, Invoice, Promotion,
GiftCard, StoreCredit, LoyaltyAccount, Referral, Subscription,
Campaign, Experiment, BlogPost, SEOOverride, MetricDefinition,
Agent, ApprovalRequest (`ai_approvals`), Notification, and
CustomerConsent (`reliability_consent_records`) all exist now.
Still genuinely absent as tables: StockReservation,
SupplierProductMapping, SupplierStockSnapshot,
SupplierPriceSnapshot, Shipment, Package, ExchangeRequest,
Dispute (supplier disputes exist as `cx_supplier_disputes`,
not a generic dispute table), ProductAttribute (covered by the
PIM attribute tables), SupportTicket, NavigationMenu,
PolicyVersion, Asset (covered by `product_media` /
`voice_assets` / `ai_contents`), Expense, AutomationWorkflow
(covered by `ai_workflows`), AutomationRun. Each lands with its
own migration + RLS + tests, in the phase that needs it.
