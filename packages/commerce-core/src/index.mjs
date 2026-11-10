// @botsteam-commerce/commerce-core — P1-01 org/store/brand/merchant/domain.
// Pure domain: Drizzle tables + Zod validation. No I/O: the caller supplies
// a `pg` Pool; this package never opens its own connection (ADR-006).

import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema.mjs";

export * from "./schema.mjs";
export * from "./validation.mjs";
export * from "./policy.mjs";
export * from "./trace.mjs";
export * from "./pricing.mjs";
export * from "./promotions.mjs";
export * from "./order-capture.mjs";
export * from "./payment-recovery.mjs";
export * from "./refunds.mjs";
export * from "./settlements.mjs";
export * from "./supplier-capabilities.mjs";
export * from "./analytics.mjs";
export * from "./funnel.mjs";
export * from "./reports.mjs";
export * from "./ai-manager.mjs";
export * from "./exports.mjs";
export * from "./ai-dashboard.mjs";
export * from "./ai-memory.mjs";
export * from "./ai-experiments.mjs";
export * from "./ai-radar.mjs";
export * from "./ai-risk.mjs";
export * from "./ai-orchestration.mjs";
export * from "./ai-workflows.mjs";
export * from "./ai-integrations.mjs";
export * from "./ai-profit.mjs";
export * from "./ai-decisions.mjs";
export * from "./ai-brief.mjs";
export * from "./ai-budgets.mjs";
export * from "./ai-cashflow.mjs";
export * from "./ai-launch.mjs";
export * from "./ai-twin.mjs";
export * from "./ai-evaluation.mjs";
export * from "./ai-qa.mjs";
export * from "./ai-truth.mjs";
export * from "./multi-store.mjs";
export * from "./multi-store-part3.mjs";
export * from "./b2b.mjs";
export * from "./d2c.mjs";
export * from "./mv.mjs";
export * from "./strategy.mjs";
export * from "./ux.mjs";
export * from "./p1.mjs";
export * from "./p2.mjs";
export * from "./agentic.mjs";
export * from "./agentic-protocols.mjs";
export * from "./ads-hub.mjs";
export * from "./notifications.mjs";
export * from "./rbac.mjs";
export * from "./scheduler.mjs";
export * from "./bi-leakage.mjs";
export * from "./bi-catalog-quality.mjs";
export * from "./bi-supplier-risk.mjs";
export * from "./bi-health.mjs";
export * from "./bi-lifecycle.mjs";
export * from "./bi-returns-prevention.mjs";
export * from "./bi-sentiment.mjs";
export * from "./bi-incubator.mjs";
export * from "./bi-trend.mjs";
export * from "./bi-market-expansion.mjs";
export * from "./bi-price-experiments.mjs";
export * from "./bi-portfolio.mjs";
export * from "./cx-returns.mjs";
export * from "./cx-sizing.mjs";
export * from "./cx-disputes.mjs";
export * from "./cx-fraud.mjs";
export * from "./cx-promises.mjs";
export * from "./cx-duty.mjs";
export * from "./cx-dunning.mjs";
export * from "./cx-loyalty.mjs";
export * from "./cx-retention.mjs";
export * from "./cx-creators.mjs";
export * from "./cx-visual-search.mjs";
export * from "./imports.mjs";
export * from "./spreadsheet.mjs";
// Wave 0064 (Advanced modules). The SaaS names are Saas-prefixed
// (createSaasSubscription, ...) because d2c.mjs already exports the
// customer subscribe-and-save create/get/cancelSubscription, and the
// API-key limiters are ApiKey-prefixed (checkApiKeyRateLimit,
// recordApiKeyCall) because ads-hub.mjs already exports
// checkRateLimit/recordApiCall for provider calls — export * makes
// a shared name ambiguous, so the new modules carry the prefix.
export * from "./pim.mjs";
export * from "./merchandising.mjs";
export * from "./saas-billing.mjs";
export * from "./api-keys.mjs";
export * from "./merchant-signup.mjs";
export * from "./partner-portal.mjs";
// Wave 0066: reliability + security engines.
export * from "./reliability-slo.mjs";
export * from "./reliability-ops-alerts.mjs";
export * from "./reliability-dr.mjs";
export * from "./reliability-dlq.mjs";
export * from "./reliability-cdn.mjs";
export * from "./reliability-search.mjs";
export * from "./reliability-rate-limit.mjs";
export * from "./reliability-mfa.mjs";
export * from "./reliability-dsar.mjs";
export * from "./reliability-consent.mjs";
export * from "./reliability-retention.mjs";
export * from "./reliability-a11y.mjs";
// Wave 0067 (FINAL, Builder D): substitute proposals (§63#4),
// §63 closure status map, Core Web Vitals measurements (§63#12).
export * from "./substitutes.mjs";
export * from "./acceptance-63.mjs";
export * from "./seo-cwv.mjs";
export * from "./b2b-depth.mjs";
export * from "./b2b-edi.mjs";
export * from "./marketplace-connectors.mjs";
export * from "./marketplace-walmart.mjs";
export * from "./marketplace-bonanza.mjs";
export * from "./marketplace-newegg.mjs";
export * from "./marketplace-mercadolibre.mjs";
// Wave 0067 (Builder B): curated boxes, live commerce, distributors, PIM verticals.
export * from "./curated-boxes.mjs";
export * from "./live-commerce.mjs";
export * from "./distributor.mjs";
export * from "./pim-verticals.mjs";
// Wave 0068: Voice AI (owner voice assistant loop).
export * from "./voice.mjs";
// Wave 0072: WhatsApp engine (cart recovery, Comment-to-DM funnels, festival campaigns).
export * from "./whatsapp.mjs";
// Wave 0071: Owner Single-Chat UI.
export * from "./owner-chat.mjs";
// Wave 0075: Telegram Bot + Channel Monitoring engine.
export * from "./telegram.mjs";
export * from "./telegram-monitor.mjs";
// Wave 0069: Self-hosted LLM Brain (engine only).
// NOTE (Builder B): NOT `export *` — llm.mjs's listProviders /
// getProvider collide with ads-hub.mjs, and a star export makes
// both names ambiguous, which breaks every importer of this index
// that uses the ads-hub names (admin.mjs failed to load). Only the
// non-colliding names are re-exported; listProviders / getProvider
// are imported by relative path where needed.
export {
  LLM_PROVIDERS,
  LLM_TASKS,
  LLM_TIERS,
  LLM_DEFAULT_MODEL,
  llmTextContainsPii,
  setProvider,
  completeChat,
  probeEndpoint,
  runBrainCycle,
} from "./llm.mjs";
// Wave 0067 (Builder A): B2B2C + preorder/backorder + digital.
export * from "./b2b2c.mjs";
export * from "./preorder.mjs";
export * from "./digital.mjs";

/** Build a typed Drizzle client over a caller-supplied pg Pool. */
export function createDrizzle(pool) {
  if (!pool || typeof pool.query !== "function") {
    throw new Error("createDrizzle requires a pg Pool");
  }
  return drizzle(pool, { schema });
}
