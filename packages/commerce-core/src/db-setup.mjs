// Shared Postgres test setup for @botsteam-commerce/commerce-core.
// - Drops ALL commerce tables, applies migrations 0001 + 0002 in order.
// - Creates the non-superuser app role `commerce_app` (superusers bypass
//   RLS even when FORCED — CI run 42337835310 proved it) and returns an
//   owner pool (DDL only) plus an app pool (all test queries).
// - `asOrg(app, orgId, fn)` runs fn inside a tx with app.org_id set
//   (null = unset, fail-closed).
// Tests SKIP loudly when TEST_DATABASE_URL is unset — a skip is never a pass.

import { readFileSync } from "node:fs";
import pg from "pg";

export const ALL_TABLES = [
  "ad_recommendations",
  "ad_metrics",
  "ad_campaigns",
  "chargebacks",
  "settlement_batches",
  "settlement_lines",
  "supplier_capabilities",
  "ai_daily_truth",
  "ai_supplier_truth",
  "ai_reconciliation_runs",
  "store_niches",
  "store_brand_kits",
  "store_pages",
  "library_themes",
  "store_theme_assignments",
  "store_domain_status",
  "store_psp_configs",
  "store_seo_checks",
  "store_policies",
  "store_qa_runs",
  "store_marketing_budgets",
  "store_isolation_probes",
  "b2b_companies",
  "b2b_company_contacts",
  "b2b_price_lists",
  "b2b_price_list_items",
  "b2b_rfqs",
  "b2b_quotations",
  "b2b_purchase_orders",
  "b2b_sales_agents",
  "b2b_agent_companies",
  "b2b_agent_activities",
  "b2b_commissions",
  "d2c_recommendations",
  "d2c_recommendation_events",
  "d2c_bundles",
  "d2c_subscriptions",
  "d2c_subscription_orders",
  "d2c_price_rules",
  "d2c_price_changes",
  "mv_vendors",
  "mv_vendor_offers",
  "mv_vendor_commissions",
  "mv_resellers",
  "mv_reseller_price_lists",
  "mv_reseller_orders",
  "mv_affiliates",
  "mv_affiliate_clicks",
  "mv_affiliate_orders",
  "mv_po_fulfilments",
  "mv_gift_orders",
  "mv_gift_recipients",
  "mv_order_channels",
  "strategy_evaluations",
  "strategy_model_scores",
  "ux_compare_lists",
  "ux_compare_items",
  "ux_quiz_sessions",
  "ux_product_videos",
  "p1_competitors", "p1_competitor_prices", "p1_price_events", "p1_demand_forecasts",
  "p1_stockout_warnings", "p1_negotiations", "p1_negotiation_steps", "p1_creatives",
  "p1_creative_variants", "p1_creative_results", "p1_clv_cohorts", "p1_churn_signals",
  "p1_allocations", "p1_store_scores",
  "p2_brand_checks", "p2_supplier_quality", "p2_profit_opportunities",
  "p2_profit_allocations", "p2_lab_scenarios", "p2_tenants",
  "p2_tenant_limits", "p2_billing_events",
  "agentic_gateway_configs", "agentic_agent_sessions", "agentic_checkout_sessions",
  "agentic_delegated_tokens", "agentic_order_webhooks", "agentic_discovery_events",
  "ads_hub_provider_configs", "ads_hub_permissions", "ads_hub_feeds", "ads_hub_feed_generations",
  "ads_hub_tracking", "ads_hub_clicks", "ads_hub_attributions", "ads_hub_optimizations",
  "ads_hub_alerts", "ads_hub_rate_limits",
  "notifications", "notification_providers", "scheduler_runs", "scheduler_jobs",
  "bi_profit_leaks", "bi_leak_thresholds", "bi_catalog_scores", "bi_supplier_risk_scores",
  "cx_return_reasons", "return_request_lines", "cx_supplier_disputes", "cx_dispute_evidence",
  "cx_delivery_promises", "cx_transit_estimates", "cx_duty_rates", "cx_fraud_rules",
  "cx_fraud_reviews", "cx_dunning_attempts",
  "loyalty_programs", "loyalty_accounts", "loyalty_ledger", "gift_cards",
  "gift_card_transactions", "store_credit_ledger", "referrals", "visual_search_queries",
  "retention_events", "size_fit_profiles", "size_exchanges", "creators",
  "creator_content", "creator_payout_statements", "agentic_protocols",
  "agentic_protocol_sessions", "agentic_protocol_events",
  "pim_taxonomy_nodes", "pim_attribute_sets", "pim_attributes",
  "pim_attribute_values", "pim_enrichments", "pim_bulk_edits", "pim_channel_mappings",
  "merch_rules", "merch_featured_collections",
  "saas_subscriptions", "saas_invoices", "saas_usage_daily", "saas_kyc_cases",
  "api_keys", "api_key_usage_daily", "merchant_signups", "partner_sessions",
  "app_listings",
  "analytics_facts",
  "order_margins",
  "metric_definitions",
  "ai_agents",
  "ai_policies",
  "ai_opportunities",
  "ai_action_plans",
  "ai_executions",
  "ai_approvals",
  "ai_financial_snapshots",
  "ai_alerts",
  "voice_assets",
  "competitor_reports",
  "competitor_prices",
  "competitor_products",
  "competitors",
  "translations",
  "store_locales",
  "product_size_charts",
  "size_chart_rows",
  "size_charts",
  "invoices",
  "ai_contents",
  "ai_jobs",
  "posts",
  "reviews",
  "wishlist_items",
  "promotion_usages",
  "promotion_rules",
  "promotions",
  "announcements",
  "collection_products",
  "collections",
  "payment_intent_refs",
  "checkout_price_quotes",
  "shipping_rules",
  "tax_rules",
  "site_revisions",
  "store_flags",
  "redirects",
  "page_blocks",
  "pages",
  "themes",
  "trace_events",
  "owner_sessions",
  "provider_error_map",
  "provider_credentials",
  "kill_switches",
  "budget_reservations",
  "budgets",
  "policy_decisions",
  "policies",
  "role_assignments",
  "role_permissions",
  "owner_roles",
  "customer_sessions",
  "customer_addresses",
  "customers",
  "ledger_entries",
  "ledger_accounts",
  "ledger_journals",
  "fx_rates",
  "outbox_messages",
  "inbox_messages",
  "audit_events",
  "refunds",
  "return_requests",
  "tracking_events",
  "fulfillments",
  "supplier_purchases",
  "payment_events",
  "payment_intents",
  "merchant_order_lines",
  "merchant_orders",
  "state_transitions",
  "checkout_lines",
  "checkout_sessions",
  "cart_items",
  "price_quotes",
  "carts",
  "variant_option_values",
  "product_option_values",
  "product_options",
  "supplier_offers",
  "supplier_products",
  "suppliers",
  "product_variants",
  "products",
  "organization_members",
  "domains",
  "merchants",
  "stores",
  "brands",
  "organizations",
  // Wave 0064: these 22 tables were created by listed migrations
  // (0040-0046, 0039) but never listed here, so setupTestDb left
  // their rows standing. That broke the NEXT file's setupTestDb
  // whenever a surviving row violated a CHECK a later migration
  // re-adds — e.g. an ai_integrations kind='app' row (0064) vs the
  // 0059 kind CHECK. All 22 are CREATE TABLE IF NOT EXISTS, so
  // dropping them here is safe: the migrations re-create them.
  "ai_budget_checks",
  "ai_cashflow_snapshots",
  "ai_decisions",
  "ai_events",
  "ai_experiment_outcomes",
  "ai_experiments",
  "ai_incidents",
  "ai_integrations",
  "ai_launch_flows",
  "ai_memories",
  "ai_predictions",
  "ai_probes",
  "ai_recoveries",
  "ai_rule_weights",
  "ai_simulations",
  "ai_workflows",
  "custom_reports",
  "import_job_rows",
  "import_jobs",
  "inventory_records",
  "product_media",
  "seo_overrides",
  // Wave 0065: BI Wave 2 tables.
  "bi_health_scores",
  "bi_kpi_thresholds",
  "bi_kpi_breaches",
  "bi_lifecycle_stages",
  "bi_lifecycle_actions",
  "bi_review_sentiment",
  "bi_sentiment_scores",
  "bi_incubator_ideas",
  "bi_incubator_gates",
  "bi_trend_signals",
  "bi_market_rankings",
  "bi_price_experiments",
  "bi_portfolio_budgets",
  "bi_portfolio_allocations",
  "bi_return_recommendations",
  // Wave 0066: Reliability + Security + Docs tables.
  "reliability_slos",
  "reliability_slo_measurements",
  "reliability_slo_breaches",
  "reliability_alert_routes",
  "reliability_drills",
  "reliability_cdn_configs",
  "reliability_cdn_invalidations",
  "reliability_mfa_enrollments",
  "reliability_rate_limit_buckets",
  "reliability_rate_limit_blocks",
  "reliability_dsar_requests",
  "reliability_consent_records",
  "reliability_cmp_configs",
  "reliability_retention_policies",
  "reliability_retention_runs",
  "reliability_a11y_findings",
  "reliability_search_analytics",
  "reliability_dlq_messages",
  // Wave 0067: Final wave §42/§60 + §63 closure tables.
  "b2b2c_channels",
  "b2b2c_orders",
  "preorder_reservations",
  "digital_deliveries",
  "curated_boxes",
  "live_events",
  "live_event_pins",
  "distributor_tiers",
  "distributor_accounts",
  "b2b_company_branches",
  "b2b_proforma_invoices",
  "b2b_contracts",
  "b2b_collections",
  "b2b_edi_documents",
  "marketplace_connector_status",
  "substitute_proposals",
  "pim_vertical_templates",
  "s67_cwv_measurements",
  // Wave 0068: Voice AI (owner voice assistant loop).
  "voice_configs",
  "voice_sessions",
  "voice_turns",
  "voice_suggestions",
  // Wave 0069: Self-hosted LLM Brain (engine only).
  "llm_providers",
  "llm_calls",
  "brain_cycles",
  // Wave 0071: Owner Single-Chat UI.
  "owner_conversations",
  "owner_messages",
  // Wave 0072: WhatsApp engine (cart recovery, Comment-to-DM funnels, festival campaigns).
  "wa_optins",
  "wa_messages",
  "wa_funnels",
  "wa_funnel_events",
  "wa_campaigns",
  // Wave 0073: No-API Supplier Fallback Kit.
  "supplier_fallbacks",
  "supplier_csv_imports",
  "supplier_order_exports",
  "supplier_feeds",
  "supplier_feed_runs",
  "supplier_webhook_configs",
  "supplier_webhook_events",
  "supplier_browser_tasks",
  "supplier_internal_endpoints",
  "partner_api_requests",
  // Wave 0074: Shipment Tracking + NDR.
  "shipment_carriers",
  "shipment_ndr_cases",
  "ndr_attempts",
  "ndr_reasons",
  "shipment_tracking_refs",
  // Wave 0075: Telegram Bot + Channel Monitoring.
  "telegram_bots",
  "telegram_chats",
  "telegram_commands",
  "telegram_monitored_channels",
  "telegram_product_mentions",
  "telegram_listings",
];

const MIGRATIONS = ["0001_p1_01_org_store.sql", "0002_p1_02_products.sql", "0003_p1_03_checkout.sql", "0004_p1_04_orders.sql", "0005_p1_05_journal.sql", "0006_p1_06_ledger.sql", "0007_p1_07_access.sql", "0008_p1_08_policy.sql", "0009_p1_09_budget.sql", "0010_p1_10_vault.sql", "0011_p1_11_owner_sessions.sql", "0012_p1_12_trace.sql", "0013_p2_01_domains.sql", "0014_p2_02_theme.sql", "0015_p2_06_checkout.sql", "0016_p2_10_redirects.sql", "0017_p2_11_revisions.sql", "0018_p3_01_payment_states.sql", "0019_p3_02_pricing.sql", "0020_p3_03_webhook_inbox.sql", "0021_ms_collections.sql", "0022_ms_shell.sql", "0023_p4_promotions.sql", "0024_ms_blog.sql", "0025_ms_reviews.sql", "0026_ai_foundation.sql", "0027_invoices.sql", "0028_size_charts.sql", "0029_invoices_tax_country.sql", "0030_translations.sql", "0031_competitor_research.sql", "0032_voice.sql", "0033_ad_optimisation.sql", "0034_p3_07_refund_chargeback.sql", "0035_p3_08_settlement.sql", "0036_supplier_capabilities.sql", "0037_p5_analytics_foundation.sql", "0038_phase4_ai_business_manager_v1.sql", "0039_p5_10_custom_reports.sql", "0040_phase4_v2_memory_experiments.sql", "0041_phase4_v2_orchestration.sql", "0042_phase4_v2_authority_cashflow_launch.sql", "0043_phase4_p0_twin_simulations.sql", "0044_phase4_p0_excel_import.sql", "0045_phase4_p0_self_evaluation.sql", "0046_phase4_p0_qa_recovery.sql", "0047_phase4_p0_financial_truth.sql", "0048_multi_store_engine_core.sql", "0049_multi_store_engine_part2.sql", "0050_multi_store_engine_part3.sql", "0051_b2b_core.sql", "0052_d2c_extensions.sql", "0053_multi_vendor_reseller_affiliate_gifting_omnichannel.sql", "0054_strategy_engine.sql", "0055_ux_delight.sql", "0056_p1_growth.sql", "0057_p2_growth.sql", "0058_agentic_commerce.sql", "0059_ads_hub.sql", "0060_storefront_notifications_scheduler.sql", "0061_bi_wave1.sql", "0062_cx_reliability.sql", "0063_cx_experience.sql", "0064_advanced_modules.sql", "0065_bi_wave2.sql", "0066_reliability_security_docs.sql", "0067_final_wave_42_60_63.sql", "0068_voice_ai.sql", "0069_llm_brain.sql", "0071_owner_chat.sql", "0072_whatsapp.sql", "0073_supplier_fallbacks.sql", "0074_shipment_tracking_ndr.sql", "0075_telegram.sql", "0076_banggood_supplier.sql", "0077_supplier_adapters.sql"];

export const DATABASE_URL = process.env.TEST_DATABASE_URL;
export const hasDb = Boolean(DATABASE_URL);
export const skipReason = "TEST_DATABASE_URL not set — no database to test against";

export async function setupTestDb() {
  const owner = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  await owner.query(`DROP TABLE IF EXISTS ${ALL_TABLES.join(", ")} CASCADE`);
  // Sequences are not tables: a standalone sequence survives the
  // table drop, so reset it explicitly — otherwise order numbers
  // (and any later sequence) carry over between test files.
  await owner.query(`DROP SEQUENCE IF EXISTS order_number_seq CASCADE`);
  await owner.query(`DROP SEQUENCE IF EXISTS saas_invoice_number_seq CASCADE`);
  await owner
    .query(
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'commerce_app') THEN
          CREATE ROLE commerce_app LOGIN NOSUPERUSER PASSWORD 'commerce_app';
        END IF;
      END $$;`,
    )
    .catch(async (err) => {
      if (err.code !== "42501") throw err;
      const { rows } = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = 'commerce_app'");
      if (!rows.length) {
        throw new Error("commerce_app role missing — run the DEV_SETUP.md one-time setup (needs a Postgres superuser)");
      }
    });
  for (const file of MIGRATIONS) {
    const migration = readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf-8");
    await owner.query(migration);
  }
  const appUrl = new URL(DATABASE_URL);
  appUrl.username = "commerce_app";
  appUrl.password = "commerce_app";
  const app = new pg.Pool({ connectionString: appUrl.toString(), max: 5 });
  return { owner, app };
}

export async function teardownTestDb({ owner, app }) {
  if (app) await app.end();
  if (owner) await owner.end();
}

export async function asOrg(app, orgId, fn) {
  const client = await app.connect();
  try {
    await client.query("BEGIN");
    if (orgId) await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
