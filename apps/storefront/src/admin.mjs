// admin.mjs — the owner admin UI (Master Spec §23, Phase 2).
//
// Server-rendered pages under /admin, in the storefront app — no
// separate admin app and no new auth system (settled design): the
// owner proves the org with the SAME owner session cookie
// (owner_token) as preview, resolved by resolve_owner_session()
// against the SHA-256 hash. A missing or expired session is the
// same generic 404 as an unknown host — nothing leaks.
//
// Every read is org-scoped: the handler runs inside a transaction
// with app.org_id set (withOrgTx), so RLS confines every row to
// the session's org. Nothing here is ever public-cached, and
// nothing is invented: counts and totals come from the real
// tables, empty states say so honestly.
//
// Slice A is READ-ONLY (dashboard, stores, products, orders,
// customers, promotions). Writes (theme builder, posts, reviews)
// arrive in later slices behind the same gate.

import { escapeHtml, formatPrice } from "./render.mjs";
import { hashCartToken } from "./cart.mjs";
import { getActiveTheme, resolveTokens } from "./theme.mjs";
import { createPost, transitionPost } from "./posts.mjs";
import { transitionReview } from "./reviews.mjs";
import { getOrCreateInvoice, getInvoiceDetail, voidInvoice, renderInvoiceHtml } from "./invoices.mjs";
import { parseSizeChartRows, createSizeChart, draftSizeChartWithAi, transitionSizeChart, assignSizeChartToProduct } from "./size-charts.mjs";
import { draftAPlusContent, transitionAPlus, renderAPlusSection } from "./a-plus.mjs";
import { listStoreLocales, enableLocale, setDefaultLocale, draftTranslation, transitionTranslation } from "./translations.mjs";
import { addCompetitor, setCompetitorStatus, addCompetitorProduct, linkCompetitorProduct, recordPrice, draftCompetitorReport, transitionCompetitorReport } from "./competitor-research.mjs";
import { draftVoiceDescription, draftVoiceNote, transitionVoiceAsset } from "./voice.mjs";
import { addCampaign, setCampaignStatus, recordMetrics, generateRecommendations, draftAdCopy, transitionRecommendation } from "./ad-optimisation.mjs";
import { findStuckPayments, recoverPayment } from "@botsteam-commerce/commerce-core";
import { listRefunds, issueRefund, resolveChargeback } from "@botsteam-commerce/commerce-core";
import { listSettlementBatches, listSettlementLines, importSettlementBatch, reconcileSettlementBatch, resolveSettlementVariance } from "@botsteam-commerce/commerce-core";
import { registerSupplier, listSuppliers, listSupplierCapabilities, walkCapability } from "@botsteam-commerce/commerce-core";
import { getExecutiveDashboard, computeOrderMargin } from "@botsteam-commerce/commerce-core";
import { getFunnel, reconcileFunnel } from "@botsteam-commerce/commerce-core";
import { createCustomReport, listCustomReports, getCustomReport, deleteCustomReport, exportReport } from "@botsteam-commerce/commerce-core";
import { getAiDashboard } from "@botsteam-commerce/commerce-core";
import { getProductReport, getFinanceReport, getCohorts, getCampaignReport, getDataQuality, fireQualityAlerts } from "@botsteam-commerce/commerce-core";
import { DEPARTMENTS, getCommandCenter, getActivePolicy, listOpportunities, listPendingApprovals, listOpenAlerts, setPolicy, transitionPlan, executePlan, decideApproval, transitionAlert } from "@botsteam-commerce/commerce-core";
import { recordMemory, recallMemories, createExperiment, transitionExperiment, recordOutcome, concludeExperiment, getExperiment } from "@botsteam-commerce/commerce-core";
import { scanOpportunities } from "@botsteam-commerce/commerce-core";
import { assessRisk, fireRiskAlerts } from "@botsteam-commerce/commerce-core";
import { publishAgentEvent, routeUnprocessedEvents, getAgentConversation } from "@botsteam-commerce/commerce-core";
import { createWorkflow, transitionWorkflow, runWorkflow } from "@botsteam-commerce/commerce-core";
import { registerIntegration, listIntegrations, checkIntegration, seedRegistry } from "@botsteam-commerce/commerce-core";
import { getTrueProfit, getBreakEvenAdCost } from "@botsteam-commerce/commerce-core";
import { recordDecision, setDecisionOutcome, listDecisions } from "@botsteam-commerce/commerce-core";
import { getMorningBrief } from "@botsteam-commerce/commerce-core";
import { checkBudgetBurn, checkMarginFloor, listBudgetChecks } from "@botsteam-commerce/commerce-core";
import { getCashFlow, listCashFlowSnapshots } from "@botsteam-commerce/commerce-core";
import { createLaunchFlow, getLaunchFlow, transitionLaunchFlow, runLaunchFlow, runLaunchStep } from "@botsteam-commerce/commerce-core";
import { runSimulation, getSimulation, listSimulations } from "@botsteam-commerce/commerce-core";
import { getAccuracy, listRuleWeights, listPredictions, recordActual, evaluateRuleWeights, expirePredictions, recordTwinPrediction } from "@botsteam-commerce/commerce-core";
import { runAllProbes, listIncidents, listProbes, attemptRecovery, transitionIncident } from "@botsteam-commerce/commerce-core";
import { reconcileDay, listDailyTruth, listSupplierTruth, listReconciliationRuns } from "@botsteam-commerce/commerce-core";
import { transitionStore, listStoresPortfolio, proposeNiche, acceptNiche, rejectNiche, listNiches, createBrandKit, approveBrandKit, applyBrandKit, listBrandKits, saveLibraryTheme, listLibraryThemes, applyThemeToStore, createStorePage, publishStorePage, unpublishStorePage, listStorePages, verifyStoreDomain, listStoreDomainStatus, configureStorePsp, listStorePspConfigs, activateStorePsp, disableStorePsp, generateStorePolicy, listStorePolicies, approveStorePolicy, publishStorePolicy, unpublishStorePolicy, runSeoChecklist, runStoreQa, listStoreQaRuns, stageStore, publishStore, rollbackStore, listStoreRevisions, createStoreBudget, listStoreBudgets, activateStoreBudget, pauseStoreBudget, checkStoreBudget, verifyCustomerIsolation, listIsolationProbes, getStoreFinanceSummary, getCrossStoreIntelligence, createCompany, getCompany, listCompanies, approveCompany, rejectCompany, suspendCompany, addCompanyContact, listCompanyContacts, createPriceList, getPriceList, listPriceLists, activatePriceList, archivePriceList, setPriceListItem, listPriceListItems, getCompanyPrice, createRfq, listRfqs, submitRfq, declineRfq, createQuotation, listQuotations, sendQuotation, acceptQuotation, declineQuotation, createPurchaseOrder, listPurchaseOrders, submitPurchaseOrder, approvePurchaseOrder, rejectPurchaseOrder, cancelPurchaseOrder, convertPurchaseOrderToOrder, getCompanyOutstanding, createSalesAgent, listSalesAgents, assignAgentToCompany, listAgentCompanies, logAgentActivity, listAgentActivities, recordCommission, listAgentCommissions, markCommissionPaid } from "@botsteam-commerce/commerce-core";
import { catalogTemplate, exportCatalog, createImportJob, getImportJob, listImportJobs, getImportJobRows, validateImportJob, commitImportJob, rollbackImportJob, retryFailedRows, exportFailedRows, IMPORT_KINDS, CATALOG_SHEETS } from "@botsteam-commerce/commerce-core";
import { createSupplierAdapter } from "@botsteam-commerce/supplier";
import { computeRecommendations, activateRecommendation, pauseRecommendation, proposeBundles, submitBundleForApproval, approveBundle, rejectBundle, runSubscriptionCharges, pauseSubscription, cancelSubscription, createPriceRule, freezePriceRule, unfreezePriceRule, applyPriceRules, createD2cExperiment } from "@botsteam-commerce/commerce-core";
import { createVendor, approveVendor, rejectVendor, suspendVendor, createVendorOffer, activateVendorOffer, pauseVendorOffer, archiveVendorOffer, computeVendorCommissions, recordVendorCommissionPaid, reconcileVendorCommission, createReseller, approveReseller, rejectReseller, suspendReseller, setResellerPrice, createResellerOrder, createAffiliate, approveAffiliate, rejectAffiliate, suspendAffiliate, createGiftOrder, submitGiftOrder, fulfillGiftOrder, createPosOrder } from "@botsteam-commerce/commerce-core";
import { evaluateProductMarket, getStrategyEvaluation, gradeStrategyEvaluation, setStrategyModelFlag, getStrategyModelFlags, STRATEGY_MODELS, STRATEGY_MODEL_LABELS } from "@botsteam-commerce/commerce-core";
import { createVideo, setVideoStatus, listVideosForAdmin } from "@botsteam-commerce/commerce-core";
import { createCompetitor, archiveCompetitor, listCompetitors, recordCompetitorPrice, listPriceEvents, acknowledgePriceEvent, dismissPriceEvent, generateForecast, listForecasts, cashRequirementForForecast, checkStockouts, listStockoutWarnings, acknowledgeStockoutWarning, resolveStockoutWarning, createNegotiation, listNegotiations, listNegotiationSteps, proposeTerms, counterTerms, acceptNegotiation, rejectNegotiation, expireNegotiation, createCreative, addCreativeVariant, recordCreativeResult, listCreatives, listCreativeVariants, pickCreativeWinner, approveCreative, activateCreative, pauseCreative, archiveCreative, computeCohorts, listCohorts, detectChurnSignals, listChurnSignals, actionChurnSignal, dismissChurnSignal, scoreStores, listStoreScores, proposeAllocation, listAllocations, approveAllocation, rejectAllocation, executeAllocation } from "@botsteam-commerce/commerce-core";
import { runBrandChecks, listBrandChecks, getBrandCoverage, acknowledgeBrandCheck, dismissBrandCheck, computeSupplierQuality, reviewSupplierQuality, listSupplierQuality, createProfitOpportunity, listProfitOpportunities, buildProfitPlan, listProfitAllocations, approveProfitAllocation, rejectProfitAllocation, executeProfitAllocation, createLabScenario, runLabScenario, listLabScenarios, provisionTenant, P2_TENANT_PLANS, listTenants, listProvisionedTenants, checkTenantLimit, listBillingEvents, changeTenantPlan, suspendTenant, cancelTenant } from "@botsteam-commerce/commerce-core";
import { getGatewayConfig, setGatewayConfig, buildUcpProfile, listAgentSessions, cancelAgentSession, listCheckoutSessions, cancelCheckoutSession, issueDelegatedToken, listDelegatedTokens, revokeDelegatedToken, listOrderWebhooks, deliverOrderWebhook, acknowledgeWebhook, getDiscoveryAnalytics } from "@botsteam-commerce/commerce-core";
import { adminEmitOrderWebhook } from "./agentic-routes.mjs";
import { createPromotion, activatePromotion } from "@botsteam-commerce/commerce-core";
import { ADS_PROVIDERS, listProviders, getProvider, connectProvider, disconnectProvider, discoverPermissions, generateFeed, configureTracking, verifyTracking, createHubCampaign, importPerformance, attributeOrder, recommendBudget, monitorCampaigns, approveOptimization, rejectOptimization, applyOptimization, acknowledgeAlert, resolveAlert } from "@botsteam-commerce/commerce-core";
import { queueNotification, flushNotificationQueue, listNotifications, connectNotificationProvider, getNotificationProviderStatus } from "@botsteam-commerce/commerce-core";
import { runScheduler, listSchedulerRuns, setSchedulerJobEnabled, listSchedulerJobs, SCHEDULER_JOBS, drillOwnerPool, endDrillOwnerPool } from "@botsteam-commerce/commerce-core";
import { detectProfitLeaks, listLeaks, acknowledgeLeak, resolveLeak, listLeakThresholds, setLeakThreshold, LEAK_TYPES, DEFAULT_LEAK_THRESHOLDS, scoreCatalog, listCatalogScores, getProductScore, scoreSupplierRisk, listSupplierRisk, BI_RISK_ALERT_SCORE, BI_RISK_CONCENTRATION_MAX_BPS } from "@botsteam-commerce/commerce-core";
import { returnsQueuePage, returnDetailPage, returnReasonsPage, returnActionRoute, addReturnReasonRoute, toggleReturnReasonRoute } from "./cx-returns-pages.mjs";
import { disputesQueuePage, disputeDetailPage, fraudQueuePage, fraudReviewDetailPage, disputeCreateRoute, disputeEvidenceRoute, disputeProposeRoute, disputeResolveRoute, disputeTransitionRoute, fraudScoreRoute, fraudRuleRoute, fraudReviewTransitionRoute } from "./cx-disputes-fraud-pages.mjs";
import { promisesPage, promiseAccuracyPage, dutyRatesPage, dunningPage, recordDeliveryRoute, accuracyRecomputeRoute, dutySaveRoute, dutyBackfillRoute, dunningScheduleRoute, dunningReviewRoute } from "./cx-promises-pages.mjs";
import { loyaltyPage, loyaltySaveRoute, loyaltyStatusRoute, giftCardStatusRoute, referralCreateRoute, visualSearchPage, retentionPage, retentionToggleRoute, sizingReportPage, sizeProductPage, sizeExchangesPage, sizeExchangeApproveRoute, sizeExchangeFulfilRoute, sizeExchangeCancelRoute, creatorsPage, creatorCreateRoute, creatorStatusRoute, creatorContentApproveRoute, creatorContentRejectRoute, payoutGenerateRoute, payoutIssueRoute, payoutPaidRoute, protocolsPage, protocolToggleRoute } from "./cx-experience-pages.mjs";
// --- Wave 0067 (Builder C): B2B depth + EDI + marketplace connectors pages ---
import { branchesPage, branchCreateRoute, branchRolesRoute, proformaPage, proformaIssueRoute, proformaConvertRoute, proformaVoidRoute, contractsPage, contractCreateRoute, contractActionRoute, collectionsPage, collectionActionRoute, ediPage, ediReceiveRoute, ediImportRoute, ediActionRoute, connectorsPage, connectorRecordRoute, connectorVerifyRoute } from "./s67-c-pages.mjs";
// Wave 0067 (Builder A): B2B2C + preorder/backorder + digital admin pages.
import { b2b2cChannelsPage, b2b2cChannelCreateRoute, b2b2cChannelStatusRoute, b2b2cOrdersPage, b2b2cOrderStatusRoute, preordersPage, preorderAvailabilityRoute, preorderCaptureRoute, preorderCancelRoute, preorderExpireRoute, digitalDeliveriesPage, digitalMarkRoute, digitalRevokeRoute } from "./s67-a-pages.mjs";
import { healthScoreboardPage, healthComputeRoute, healthThresholdRoute, healthThresholdRemoveRoute, healthBreachRoute } from "./bi65-health-pages.mjs";
import { evaluationReportPage, gradeDemandForecastRoute, gradeCreativeWinnerRoute, gradeClvCohortRoute, gradeChurnSignalRoute } from "./bi65-evaluation-pages.mjs";
import { lifecyclePage, lifecycleActionRequestRoute, lifecycleActionDecideRoute, lifecycleActionExecuteRoute, lifecycleActionCancelRoute, returnsPreventionPage, recommendationDecideRoute } from "./bi65-lifecycle-pages.mjs";
import { sentimentPage, sentimentProductPage, sentimentRecomputeRoute } from "./bi65-sentiment-pages.mjs";
import { incubatorBoardPage, incubatorCreateRoute, incubatorValidateRoute, incubatorLaunchRoute, incubatorGraduateRoute, incubatorKillRoute } from "./bi65-incubator-pages.mjs";
import { trendsPage, trendsRecomputeRoute } from "./bi65-trend-pages.mjs";
import { marketExpansionPage, marketRecomputeRoute } from "./bi65-market-pages.mjs";
import { priceExperimentsPage, priceExperimentCreateRoute, priceExperimentStartRoute, priceExperimentOutcomeRoute, priceExperimentConcludeRoute, priceExperimentRequestApprovalRoute, priceExperimentApplyRoute, priceExperimentCancelRoute, priceExperimentDiscardRoute } from "./bi65-pricing-pages.mjs";
import { portfolioPage, portfolioCreateRoute, portfolioAllocationRoute, portfolioSubmitRoute, portfolioDecideRoute, portfolioExecuteRoute, portfolioCompleteRoute, portfolioCancelRoute } from "./bi65-portfolio-pages.mjs";
// --- Wave 0066: reliability pages ---
import { sloPage, sloCreateRoute, sloBreachRoute, alertRoutesPage, alertRouteSaveRoute } from "./reliability-slo-pages.mjs";
import { drPage, drRunRoute } from "./reliability-dr-pages.mjs";
import { dlqPage, dlqRedriveRoute, dlqDiscardRoute } from "./reliability-dlq-pages.mjs";
import { cdnPage, cdnSaveRoute, cdnInvalidateRoute } from "./reliability-cdn-pages.mjs";
import { rateLimitPage, rateLimitLiftRoute } from "./reliability-ratelimit-pages.mjs";
import { searchAnalyticsPage } from "./reliability-search-pages.mjs";
import { mfaPage, mfaEnrollRoute, mfaConfirmRoute, mfaDisableRoute, mfaRequiredRoute, mfaVerifyRoute } from "./reliability-mfa-pages.mjs";
import { dsarPage, dsarCreateRoute, dsarStartRoute, dsarFulfillRoute, dsarRejectRoute, dsarEraseRoute, dsarExportRoute, consentPage, cmpSaveRoute, retentionPage as privacyRetentionPage, retentionPolicyRoute, retentionDryRunRoute, retentionExecuteRoute, retentionCancelRoute } from "./reliability-privacy-pages.mjs";
import { a11yPage, a11yDecideRoute } from "./reliability-a11y-pages.mjs";
// Wave 0067 (Builder B): curated boxes, live commerce, distributors, PIM verticals.
import { boxesPage, boxCreateRoute, boxStatusRoute, liveEventsPage, liveEventCreateRoute, liveEventStatusRoute, livePinRoute, liveUnpinRoute, distributorsPage, distributorTierCreateRoute, distributorCreateRoute, distributorStatusRoute, verticalsPage, verticalSeedRoute, verticalApplyRoute, podArtworkApproveRoute } from "./s67-b-pages.mjs";
// Wave 0067 (Builder D): §63 closure status + substitute proposals admin pages.
import { acceptancePage, acceptanceMarkRoute, substitutesPage, substituteAcceptRoute, substituteRejectRoute, substituteCancelRoute } from "./s67-d-pages.mjs";
import { hasPermission, createRole, listRoles, grantPermission, revokePermission, assignRole, unassignRole, listMemberRoles, RBAC_PERMISSIONS } from "@botsteam-commerce/commerce-core";
import { verifyCsrfToken } from "./csrf.mjs";
import { runSupplierConformance } from "@botsteam-commerce/supplier/conformance";
import { createTestProvider } from "@botsteam-commerce/psp";
import { SUPPORTED_LOCALES } from "@botsteam-commerce/commerce-core";
import { aPlusBodySchema } from "@botsteam-commerce/commerce-core";
import { themeTokensSchema } from "@botsteam-commerce/commerce-core";
import { createTaxonomyNode, listTaxonomyTree, createAttributeSet, transitionAttributeSet, listAttributeSets, createAttribute, listAttributes, setAttributeValue, getProductAttributes, draftEnrichment, approveEnrichment, rejectEnrichment, applyEnrichment, createBulkEdit, applyBulkEdit, cancelBulkEdit, setChannelMapping, CHANNELS, VALUE_TYPES } from "../../../packages/commerce-core/src/pim.mjs";
import { createRule, transitionRule, listRules, evaluateListing, setFeaturedCollection, unsetFeaturedCollection, listFeaturedCollections, setCollectionPosition, createMerchandisingExperiment, MERCH_SCOPES, MERCH_ACTIONS } from "../../../packages/commerce-core/src/merchandising.mjs";
import { assertTenantActive, createSaasSubscription, activateSubscription, markPastDue, cancelSaasSubscription, getSaasSubscription, listSubscriptions, createInvoice, issueInvoice, recordInvoicePaid, getInvoice, listInvoices, createKycCase, requestMoreInfo, approveKyc, rejectKyc, getKycCase, listUsageDaily, runUsageMeteringRollup, runSaasTrialExpiry } from "../../../packages/commerce-core/src/saas-billing.mjs";
import { issueApiKey, listApiKeys, revokeApiKey, getApiKey } from "../../../packages/commerce-core/src/api-keys.mjs";
// Wave 0069: llm.mjs is imported by relative path — its
// listProviders/getProvider collide with ads-hub.mjs in the package
// index, where `export *` makes both names ambiguous (same reason
// as the API router's llm import).
import { LLM_PROVIDERS, listProviders as listLlmProviders, setProvider as setLlmProvider, probeEndpoint as probeLlmEndpoint } from "../../../packages/commerce-core/src/llm.mjs";
import { connectVoiceProvider, submitVoiceTranscript, approveVoiceSuggestion, rejectVoiceSuggestion } from "../../../packages/commerce-core/src/voice.mjs";
import { createImportDraft } from "../../../packages/commerce-core/src/telegram-monitor.mjs";
import { expireStaleSignups, getWizardProgress } from "../../../packages/commerce-core/src/merchant-signup.mjs";
import { issuePartnerToken, listPartnerSessions, revokePartnerSession, getVendorDashboard, getCreatorDashboard } from "../../../packages/commerce-core/src/partner-portal.mjs";
// Wave 0071 (Builder C): owner single-chat UI.
import { chatPage, chatNewRoute, chatSendRoute, chatApproveRoute, chatRejectRoute } from "./chat-pages.mjs";
// Wave 0073 (Builder B): No-API supplier fallback kit admin hub + detail page.
import { fallbacksHubPage, fallbackDetailPage, fallbackOrdersExportRoute, fallbackCsvRoute, fallbackFeedRoute, fallbackWebhookRoute, fallbackBrowserTaskCreateRoute, fallbackBrowserTaskActionRoute, fallbackInternalEndpointRoute, fallbackApiRequestDraftRoute, fallbackApiRequestSendRoute, fallbackApiRequestResolveRoute } from "./supplier-fallbacks-pages.mjs";

/** One audit row for an admin control action, stamped with the request's trace ID. */
export async function writeAdminAudit(client, { orgId, memberId, entityType, entityId, action, details, traceId }) {
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'owner', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, memberId, entityType, entityId, action, JSON.stringify(details ?? {}), traceId],
  );
}

/** Resolve the owner session cookie to its org + member — or null. */
export async function resolveAdminOrg(pool, ownerToken) {
  const { rows } = await pool.query("SELECT * FROM resolve_owner_session($1)", [
    hashCartToken(ownerToken ?? ""),
  ]);
  return rows.length === 0 ? null : { orgId: rows[0].org_id, memberId: rows[0].member_id };
}

// --- RBAC enforcement (Wave 0060) ---
// Guarded admin POSTs call this first: owners always pass (the DB
// has_permission function covers the owner bypass); a non-owner
// member without the permission gets a 403 response and the write
// never runs. A null memberId fails closed (denied).
export async function denyWithoutPermission(client, orgId, memberId, permission) {
  const allowed = await hasPermission(client, orgId, memberId, permission);
  return allowed ? null : { status: 403, html: "<h1>Forbidden</h1>" };
}

export const ADMIN_NAV = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/stores", label: "Stores" },
  { href: "/admin/products", label: "Products" },
  { href: "/admin/orders", label: "Orders" },
  { href: "/admin/customers", label: "Customers" },
  { href: "/admin/promotions", label: "Discounts" },
  { href: "/admin/theme", label: "Theme" },
  { href: "/admin/posts", label: "Blog" },
  { href: "/admin/reviews", label: "Reviews" },
  { href: "/admin/imports", label: "Imports" },
  { href: "/admin/b2b", label: "B2B" },
  // --- Wave 0067 (Builder C): B2B depth + EDI + marketplace connectors ---
  { href: "/admin/b2b/branches", label: "B2B Branches" },
  { href: "/admin/b2b/proforma", label: "Pro-forma Invoices" },
  { href: "/admin/b2b/contracts", label: "B2B Contracts" },
  { href: "/admin/b2b/collections", label: "Collections & Aging" },
  { href: "/admin/b2b/edi", label: "EDI Documents" },
  { href: "/admin/marketplace/connectors", label: "Marketplace Connectors" },
  { href: "/admin/d2c", label: "D2C" },
  { href: "/admin/vendors", label: "Vendors" },
  { href: "/admin/strategy", label: "Strategy" },
  { href: "/admin/videos", label: "Videos" },
  { href: "/admin/p1", label: "P1 Growth" },
  { href: "/admin/p2", label: "P2 Growth" },
  { href: "/admin/agentic", label: "Agentic Commerce" },
  { href: "/admin/ads/hub", label: "Ads Hub" },
  { href: "/admin/bi/leaks", label: "Profit Leakage" },
  { href: "/admin/bi/catalog-quality", label: "Catalog Quality" },
  { href: "/admin/bi/supplier-risk", label: "Supplier Risk" },
  { href: "/admin/bi/health", label: "Health Scoreboard" },
  { href: "/admin/bi/evaluations", label: "Evaluation Report" },
  { href: "/admin/bi/lifecycle", label: "Product Lifecycle" },
  { href: "/admin/bi/returns-prevention", label: "Returns Prevention" },
  { href: "/admin/bi/sentiment", label: "Review Sentiment" },
  { href: "/admin/bi/incubator", label: "Incubator" },
  { href: "/admin/bi/trends", label: "Trends" },
  { href: "/admin/bi/market-expansion", label: "Market Expansion" },
  { href: "/admin/bi/price-experiments", label: "Price Experiments" },
  { href: "/admin/bi/portfolio", label: "Portfolio" },
  { href: "/admin/cx/returns", label: "Returns" },
  { href: "/admin/cx/disputes", label: "Supplier Disputes" },
  { href: "/admin/cx/fraud", label: "Fraud Reviews" },
  { href: "/admin/cx/promises", label: "Delivery Promises" },
  { href: "/admin/cx/accuracy", label: "Promise Accuracy" },
  { href: "/admin/cx/duty", label: "Duty Rates" },
  { href: "/admin/cx/dunning", label: "Dunning" },
  { href: "/admin/cx/loyalty", label: "Loyalty & Gift Cards" },
  { href: "/admin/cx/visual-search", label: "Visual Search" },
  { href: "/admin/cx/retention", label: "Retention" },
  { href: "/admin/cx/sizing", label: "Sizing & Exchanges" },
  { href: "/admin/cx/creators", label: "Creators" },
  { href: "/admin/cx/protocols", label: "Agentic Protocols" },
  { href: "/admin/scheduler", label: "Scheduler" },
  // Wave 0069: Self-hosted LLM brain (AI section — the AI Business
  // Manager page itself has no ADMIN_NAV entry; this sits with the
  // scheduler that runs its cycle).
  { href: "/admin/ai-brain", label: "AI Brain" },
  // Wave 0068: Voice AI (owner voice assistant loop) — shares the
  // /admin/voice page with the 0032 voice-assets list below.
  { href: "/admin/voice", label: "Voice AI" },
  // Wave 0071: owner single-chat UI — sits with the AI pages.
  { href: "/admin/chat", label: "Chat" },
  { href: "/admin/notifications", label: "Notifications" },
  { href: "/admin/roles", label: "Roles" },
  { href: "/admin/pim", label: "PIM" },
  { href: "/admin/merchandising", label: "Merchandising" },
  { href: "/admin/saas", label: "SaaS Billing" },
  { href: "/admin/api-keys", label: "API Keys" },
  { href: "/admin/partners", label: "Partners" },
  { href: "/admin/apps", label: "App Marketplace" },
  { href: "/admin/reliability/slos", label: "SLOs" },
  { href: "/admin/reliability/alert-routes", label: "Alert Routes" },
  { href: "/admin/reliability/dr", label: "DR Restore Drill" },
  { href: "/admin/reliability/dlq", label: "Dead-letter Queue" },
  { href: "/admin/reliability/cdn", label: "CDN" },
  { href: "/admin/reliability/rate-limits", label: "Rate Limits" },
  { href: "/admin/reliability/search", label: "Search Analytics" },
  { href: "/admin/reliability/mfa", label: "Two-Step Verification (MFA)" },
  { href: "/admin/reliability/dsar", label: "Data-Subject Requests" },
  { href: "/admin/reliability/consent", label: "Consent & CMP" },
  { href: "/admin/reliability/retention", label: "Retention" },
  { href: "/admin/reliability/a11y", label: "Accessibility" },
  // Wave 0067 (Builder A): B2B2C + preorder/backorder + digital.
  { href: "/admin/b2b2c/channels", label: "B2B2C Channels" },
  { href: "/admin/b2b2c/orders", label: "B2B2C Orders" },
  { href: "/admin/preorders", label: "Pre-orders" },
  { href: "/admin/digital/deliveries", label: "Digital Deliveries" },
  // Wave 0067 (Builder B): curated boxes, live commerce, distributors, PIM verticals.
  { href: "/admin/boxes", label: "Curated Boxes" },
  { href: "/admin/live/events", label: "Live Events" },
  { href: "/admin/partners/distributors", label: "Distributors" },
  { href: "/admin/pim/verticals", label: "PIM Verticals" },
  // Wave 0067 (Builder D): §63 closure status + substitute proposals.
  { href: "/admin/acceptance", label: "Acceptance (§63)" },
  { href: "/admin/substitutes", label: "Substitutes" },
  // Wave 0074 (Builder B): Shipment tracking + NDR admin pages.
  { href: "/admin/shipments", label: "Shipments" },
  { href: "/admin/shipments/ndr", label: "NDR" },
  // Wave 0072 (Builder C): WhatsApp admin page.
  { href: "/admin/whatsapp", label: "WhatsApp" },
  // Wave 0075 (Builder C): Telegram bot + channel monitoring admin page.
  { href: "/admin/telegram", label: "Telegram" },
  // Wave 0073 (Builder B): No-API supplier fallback kit.
  { href: "/admin/suppliers/fallbacks", label: "Supplier Fallbacks" },
];

const ADMIN_STYLE = `
:root{--admin-bg:#f1f5f9;--admin-surface:#ffffff;--admin-ink:#0f172a;--admin-muted:#475569;--admin-line:#e2e8f0;--admin-accent:#2563eb;--admin-accent-hover:#1d4ed8;--admin-sidebar-bg:#0f172a;--admin-sidebar-ink:#cbd5e1;--admin-sidebar-dim:#94a3b8;--admin-ok:#15803d;--admin-warn:#b45309;--admin-bad:#b91c1c}
*{box-sizing:border-box}
body.admin{margin:0;background:var(--admin-bg);color:var(--admin-ink);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:15px;line-height:1.5}
.admin-layout{display:flex;min-height:100vh}
.admin-sidebar{width:260px;flex-shrink:0;background:var(--admin-sidebar-bg);color:var(--admin-sidebar-ink);padding:16px 12px;position:sticky;top:0;height:100vh;overflow-y:auto}
.admin-brand{font-size:18px;font-weight:700;color:#fff;padding:4px 10px 12px}
.admin-nav-group{margin:0 0 14px}
.admin-nav-group h3{margin:0 0 4px;padding:0 10px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--admin-sidebar-dim)}
.admin-nav-group ul{list-style:none;margin:0;padding:0}
.admin-nav-group a{display:block;padding:7px 10px;border-radius:6px;color:var(--admin-sidebar-ink);text-decoration:none}
.admin-nav-group a:hover{background:#1e293b;color:#fff}
.admin-main{flex:1;min-width:0}
.admin-topbar{background:var(--admin-surface);border-bottom:1px solid var(--admin-line);padding:14px 24px}
.admin-topbar h1{margin:0;font-size:20px}
.admin-main main{padding:24px;max-width:1200px}
.admin-main h2{margin:0 0 16px;font-size:22px}
.admin-main h3{margin:20px 0 8px;font-size:16px}
.admin-card{background:var(--admin-surface);border:1px solid var(--admin-line);border-radius:10px;padding:16px 20px}
.admin-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:0 0 16px}
.admin-stat{background:var(--admin-surface);border:1px solid var(--admin-line);border-radius:10px;padding:14px 16px;margin:0;color:var(--admin-muted);font-size:14px}
.admin-stat strong{display:block;font-size:28px;line-height:1.2;color:var(--admin-ink)}
.admin-revenue{margin:0 0 16px}
.admin-quicklinks{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;margin:0 0 16px}
.admin-quicklink{background:var(--admin-surface);border:1px solid var(--admin-line);border-radius:10px;padding:12px 14px;margin:0}
.admin-quicklink a{color:var(--admin-accent);text-decoration:none;font-weight:600}
.admin-quicklink a:hover{text-decoration:underline}
.admin-table-wrap{overflow-x:auto;background:var(--admin-surface);border:1px solid var(--admin-line);border-radius:10px}
.admin-table-wrap table{width:100%;border-collapse:collapse;font-size:14px}
.admin-table-wrap th{text-align:left;padding:10px 12px;background:#f8fafc;border-bottom:1px solid var(--admin-line);color:#334155}
.admin-table-wrap td{padding:10px 12px;border-bottom:1px solid #f1f5f9;vertical-align:top}
.admin-table-wrap tr:last-child td{border-bottom:0}
.admin-main a{color:var(--admin-accent)}
.admin-main label{display:block;margin:8px 0;font-size:14px}
.admin-main input,.admin-main select,.admin-main textarea{padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:14px;max-width:100%;font-family:inherit}
.admin-main button{background:var(--admin-accent);color:#fff;border:0;border-radius:6px;padding:9px 16px;font-size:14px;cursor:pointer}
.admin-main button:hover{background:var(--admin-accent-hover)}
:focus-visible{outline:2px solid var(--admin-accent);outline-offset:2px}
@media (max-width:768px){
.admin-layout{flex-direction:column}
.admin-sidebar{width:auto;height:auto;position:static;padding:12px;overflow:visible}
.admin-main main{padding:16px}
.admin-stats{grid-template-columns:repeat(2,1fr)}
}
`;

// Wave 0070: sidebar groups. ADMIN_NAV stays the single source of
// truth; this map only groups by href. Any entry not listed here
// renders under "More", so a future wave's entry is never dropped.
const ADMIN_NAV_GROUPS = [
  { label: "Overview", hrefs: ["/admin"] },
  { label: "Catalog", hrefs: ["/admin/stores", "/admin/products", "/admin/theme", "/admin/posts", "/admin/reviews", "/admin/imports", "/admin/pim", "/admin/pim/verticals", "/admin/merchandising"] },
  { label: "Sales", hrefs: ["/admin/orders", "/admin/customers", "/admin/promotions", "/admin/b2b", "/admin/b2b/branches", "/admin/b2b/proforma", "/admin/b2b/contracts", "/admin/b2b/collections", "/admin/b2b2c/channels", "/admin/b2b2c/orders", "/admin/preorders", "/admin/digital/deliveries", "/admin/boxes", "/admin/d2c", "/admin/vendors", "/admin/partners/distributors"] },
  { label: "Marketing", hrefs: ["/admin/ads/hub", "/admin/agentic", "/admin/videos", "/admin/live/events", "/admin/strategy", "/admin/p1", "/admin/p2"] },
  { label: "Intelligence", hrefs: ["/admin/bi/leaks", "/admin/bi/catalog-quality", "/admin/bi/supplier-risk", "/admin/bi/health", "/admin/bi/evaluations", "/admin/bi/lifecycle", "/admin/bi/returns-prevention", "/admin/bi/sentiment", "/admin/bi/incubator", "/admin/bi/trends", "/admin/bi/market-expansion", "/admin/bi/price-experiments", "/admin/bi/portfolio"] },
  { label: "Experience", hrefs: ["/admin/cx/returns", "/admin/cx/disputes", "/admin/cx/fraud", "/admin/cx/promises", "/admin/cx/accuracy", "/admin/cx/duty", "/admin/cx/dunning", "/admin/cx/loyalty", "/admin/cx/visual-search", "/admin/cx/retention", "/admin/cx/sizing", "/admin/cx/creators", "/admin/cx/protocols"] },
  { label: "Operations", hrefs: ["/admin/scheduler", "/admin/notifications", "/admin/b2b/edi", "/admin/marketplace/connectors", "/admin/substitutes", "/admin/acceptance", "/admin/suppliers/fallbacks", "/admin/whatsapp", "/admin/shipments", "/admin/shipments/ndr"] },
  { label: "AI", hrefs: ["/admin/ai-brain", "/admin/voice", "/admin/chat"] },
  { label: "Platform", hrefs: ["/admin/roles", "/admin/saas", "/admin/api-keys", "/admin/partners", "/admin/apps"] },
  { label: "Reliability", hrefs: ["/admin/reliability/slos", "/admin/reliability/alert-routes", "/admin/reliability/dr", "/admin/reliability/dlq", "/admin/reliability/cdn", "/admin/reliability/rate-limits", "/admin/reliability/search", "/admin/reliability/mfa", "/admin/reliability/dsar", "/admin/reliability/consent", "/admin/reliability/retention", "/admin/reliability/a11y"] },
];

function renderAdminNav() {
  const byHref = new Map(ADMIN_NAV.map((n) => [n.href, n]));
  const seen = new Set();
  const sections = ADMIN_NAV_GROUPS.map((g) => {
    const items = g.hrefs.map((h) => byHref.get(h)).filter(Boolean);
    for (const it of items) seen.add(it.href);
    return { label: g.label, items };
  }).filter((s) => s.items.length > 0);
  const rest = ADMIN_NAV.filter((n) => !seen.has(n.href));
  if (rest.length > 0) sections.push({ label: "More", items: rest });
  return sections.map((s) => `<section class="admin-nav-group" aria-label="${escapeHtml(s.label)}"><h3>${escapeHtml(s.label)}</h3><ul>${s.items.map((n) => `<li><a href="${n.href}">${escapeHtml(n.label)}</a></li>`).join("")}</ul></section>`).join("");
}

export function renderAdminPage({ orgName, title, body }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Admin</title>
<meta name="robots" content="noindex, nofollow"><style>${ADMIN_STYLE}</style></head>
<body class="admin">
<div class="admin-layout">
<aside class="admin-sidebar"><div class="admin-brand">Admin</div><nav aria-label="Admin sections">${renderAdminNav()}</nav></aside>
<div class="admin-main"><header class="admin-topbar"><h1>Admin — ${escapeHtml(orgName)}</h1></header>
<main><h2>${escapeHtml(title)}</h2>${body}</main></div>
</div>
</body>
</html>`;
}

export function table(headers, rows) {
  if (rows.length === 0) return "<p>Nothing here yet.</p>";
  const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("");
  return `<div class="admin-table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export function storeFilter(stores, selected) {
  const options = [`<option value="">All stores</option>`].concat(
    stores.map(
      (s) => `<option value="${s.id}"${s.id === selected ? " selected" : ""}>${escapeHtml(s.name)}</option>`,
    ),
  );
  return `<form method="get"><label>Store <select name="store" onchange="this.form.submit()">${options.join("")}</select></label></form>`;
}

export async function getStores(client) {
  const { rows } = await client.query("SELECT id, slug, name, default_currency FROM stores ORDER BY name");
  return rows;
}

export async function getOrgName(client, orgId) {
  const { rows: [org] } = await client.query("SELECT name FROM organizations WHERE id = $1", [orgId]);
  return org?.name ?? "Store";
}

/** GET /admin — the overview: real counts and real order totals. */
async function dashboard(client, orgId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [counts] } = await client.query(
    `SELECT
       (SELECT COUNT(*)::int FROM stores) AS stores,
       (SELECT COUNT(*)::int FROM products p JOIN stores s ON s.id = p.store_id) AS products,
       (SELECT COUNT(*)::int FROM merchant_orders o JOIN stores s ON s.id = o.store_id) AS orders,
       (SELECT COUNT(*)::int FROM customers) AS customers,
       (SELECT COUNT(*)::int FROM promotions WHERE status = 'active') AS active_promotions`,
  );
  const { rows: revenue } = await client.query(
    `SELECT o.currency, COALESCE(SUM(o.total_minor), 0)::bigint AS revenue_minor
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id GROUP BY o.currency ORDER BY o.currency`,
  );
  // Revenue is summed PER CURRENCY — adding paise and cents
  // together would invent money, so each currency gets its own line.
  const revenueLine =
    revenue.length === 0
      ? "No orders yet."
      : revenue.map((r) => `${formatPrice(Number(r.revenue_minor), r.currency)} (${r.currency})`).join(" · ");
  const { rows: recent } = await client.query(
    `SELECT o.order_number, o.total_minor, o.currency, o.status, o.created_at, s.name AS store_name
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      ORDER BY o.created_at DESC LIMIT 5`,
  );
  const body = `
<section class="admin-stats" aria-label="Store totals">
<p class="admin-stat">Stores: <strong>${counts.stores}</strong></p>
<p class="admin-stat">Products: <strong>${counts.products}</strong></p>
<p class="admin-stat">Orders: <strong>${counts.orders}</strong></p>
<p class="admin-stat">Customers: <strong>${counts.customers}</strong></p>
<p class="admin-stat">Active promotions: <strong>${counts.active_promotions}</strong></p>
</section>
<section class="admin-quicklinks" aria-label="Quick links">
<p class="admin-quicklink"><a href="/admin/size-charts">Size charts</a></p>
<p class="admin-quicklink"><a href="/admin/a-plus">A+ content</a></p>
<p class="admin-quicklink"><a href="/admin/locales">Languages</a> &middot; <a href="/admin/translations">Translations</a></p>
<p class="admin-quicklink"><a href="/admin/competitors">Competitors</a></p>
<p class="admin-quicklink"><a href="/admin/voice">Voice</a></p>
<p class="admin-quicklink"><a href="/admin/ads">Ads</a></p>
<p class="admin-quicklink"><a href="/admin/payments">Payments</a></p>
<p class="admin-quicklink"><a href="/admin/refunds">Refunds</a></p>
<p class="admin-quicklink"><a href="/admin/settlements">Settlements</a></p>
<p class="admin-quicklink"><a href="/admin/suppliers">Suppliers</a></p>
<p class="admin-quicklink"><a href="/admin/analytics">Analytics</a></p>
<p class="admin-quicklink"><a href="/admin/ai">AI Business Manager</a> &middot; <a href="/admin/ai-brain">AI Brain</a></p>
</section>
<p class="admin-card admin-revenue">Order totals (all orders, per currency): <strong>${revenueLine}</strong></p>
<h3>Recent orders</h3>
${table(
  ["Order", "Store", "Total", "Status", "Placed"],
  recent.map((o) => [
    escapeHtml(o.order_number),
    escapeHtml(o.store_name),
    formatPrice(o.total_minor, o.currency),
    escapeHtml(o.status),
    escapeHtml(new Date(o.created_at).toISOString().slice(0, 10)),
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Overview", body }) };
}

async function storesPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const page = Math.max(0, Number(url?.searchParams.get("page") ?? 0) || 0);
  const portfolio = await listStoresPortfolio(client, orgId, { limit: 20, offset: page * 20 });
  const niches = await listNiches(client, orgId, { limit: 20 });
  const intelligence = await getCrossStoreIntelligence(client, orgId);
  const intelligenceSection = `<h2>Cross-store intelligence</h2>
<p>A ranking from real evidence only — the latest Truth rollup, open incidents, the latest QA run, budget use. A store with no rollup is unknown, never zero. The recommendation is a plan, not an action.</p>
${table(["Store", "Latest profit", "Open incidents", "Latest QA", "Budgets"], intelligence.stores.map((e) => [escapeHtml(e.name), e.latestProfitMinor === null ? "unknown" : `${e.latestProfitMinor} ${escapeHtml(e.latestTruthCurrency ?? "")}`, String(e.openIncidents), e.latestQa ?? "—", e.budgetUtilization.length ? e.budgetUtilization.map((b) => `${escapeHtml(b.channel)}/${escapeHtml(b.period)}: ${b.spentMinor === null ? "unknown" : `${b.spentMinor}/${b.capMinor}`}`).join("; ") : "—"]))}
<p>Invest in: <strong>${intelligence.recommendation.invest.storeId ? escapeHtml(intelligence.stores.find((e) => e.storeId === intelligence.recommendation.invest.storeId)?.name ?? "") : "—"}</strong> — ${escapeHtml(intelligence.recommendation.invest.reason)}</p>
<p>Needs attention: <strong>${intelligence.recommendation.attention.storeId ? escapeHtml(intelligence.stores.find((e) => e.storeId === intelligence.recommendation.attention.storeId)?.name ?? "") : "—"}</strong> — ${escapeHtml(intelligence.recommendation.attention.reason)}</p>`;
  const prev = page > 0 ? `<a href="/admin/stores?page=${page - 1}">← Previous</a>` : "";
  const next = (page + 1) * 20 < portfolio.total ? `<a href="/admin/stores?page=${page + 1}">Next →</a>` : "";
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p>Portfolio: <strong>${portfolio.total}</strong> stores · Open AI opportunities (org): <strong>${portfolio.openOpportunities}</strong> · Page ${page + 1}</p>
${table(
  ["Store", "Status", "Currency", "Primary domain", "Products", "Orders", "Latest revenue", "Latest profit", "Open incidents"],
  portfolio.stores.map((s) => [
    `<a href="/admin/stores/${s.id}">${escapeHtml(s.name)}</a>`,
    escapeHtml(s.status),
    escapeHtml(s.default_currency),
    escapeHtml(s.primary_domain ?? "—"),
    String(s.products),
    String(s.orders),
    s.latest_revenue_minor === null ? "unknown" : `${s.latest_revenue_minor} ${escapeHtml(s.latest_currency ?? "")}`,
    s.latest_profit_minor === null ? "unknown" : `${s.latest_profit_minor} ${escapeHtml(s.latest_currency ?? "")}`,
    String(s.open_incidents),
  ]),
)}
<p>${prev} ${next}</p>
${intelligenceSection}
<h2>Propose a niche</h2>
<p>A niche is scored from real evidence — demand (0–100), average margin in basis points, saturation (0–100), competitor count. The score is a fixed formula, so the same evidence always scores the same.</p>
<form method="post" action="/admin/stores/niches"><label>Name <input name="name" required></label> <label>Category <input name="category" required></label> <label>Demand (0–100) <input name="demand" type="number" min="0" max="100" value="50"></label> <label>Margin (bps) <input name="margin_bps" type="number" min="0" value="1000"></label> <label>Saturation (0–100) <input name="saturation" type="number" min="0" max="100" value="50"></label> <label>Competitors <input name="competitors" type="number" min="0" value="5"></label> <button type="submit">Propose niche</button></form>
<h2>Niches</h2>
${table(
  ["Niche", "Category", "Score", "Status", "Store", ""],
  niches.map((n) => [
    escapeHtml(n.name),
    escapeHtml(n.category),
    String(n.score),
    escapeHtml(n.status),
    n.store_id ? `<a href="/admin/stores/${n.store_id}">Store</a>` : "—",
    n.status === "proposed"
      ? `<form method="post" action="/admin/stores/niches/${n.id}/accept" style="display:inline"><input name="store_slug" placeholder="store slug" required> <button type="submit">Accept &amp; create store</button></form> <form method="post" action="/admin/stores/niches/${n.id}/reject" style="display:inline"><button type="submit">Reject</button></form>`
      : "",
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Stores", body }) };
}

async function storeDetail(client, orgId, storeId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [store] } = await client.query(
    "SELECT id, slug, name, default_currency, status FROM stores WHERE id = $1",
    [storeId],
  );
  if (!store) return { status: 404, html: renderAdminPage({ orgName, title: "Store not found", body: "<p>This store does not exist in your org.</p>" }) };
  const kits = await listBrandKits(client, orgId, store.id);
  const pages = await listStorePages(client, orgId, store.id);
  const themes = await listLibraryThemes(client, orgId);
  const domainStatus = await listStoreDomainStatus(client, orgId, store.id);
  const pspConfigs = await listStorePspConfigs(client, orgId, store.id);
  const policies = await listStorePolicies(client, orgId, store.id);
  const qaRuns = await listStoreQaRuns(client, orgId, store.id, { limit: 3 });
  const revisions = await listStoreRevisions(client, orgId, store.id, { limit: 5 });
  const finance = await getStoreFinanceSummary(client, orgId, store.id);
  const budgets = await listStoreBudgets(client, orgId, store.id);
  const probes = await listIsolationProbes(client, orgId, store.id, { limit: 5 });
  const { rows: otherStores } = await client.query("SELECT id, name FROM stores WHERE id <> $1 ORDER BY name", [store.id]);
  const { rows: seoChecks } = await client.query("SELECT item, status, evidence FROM store_seo_checks WHERE store_id = $1 ORDER BY item", [store.id]);
  const { rows: locales } = await client.query("SELECT locale, is_default FROM store_locales WHERE store_id = $1 ORDER BY locale", [store.id]);
  const nextByStatus = { draft: ["configured"], configured: ["tested"], tested: ["staged"], staged: ["live"], live: ["paused", "archived"], paused: ["live", "archived"], active: ["paused", "archived"], archived: [] };
  const transitions = (nextByStatus[store.status] ?? []).map((to) => {
    const action = to === "staged" ? `/admin/stores/${store.id}/stage` : to === "live" ? `/admin/stores/${store.id}/publish` : `/admin/stores/${store.id}/transition`;
    const hidden = to === "staged" || to === "live" ? "" : `<input type="hidden" name="to" value="${to}">`;
    return `<form method="post" action="${action}" style="display:inline">${hidden}<button type="submit">${to === "live" ? "Go live (owner approval)" : to === "archived" ? "Archive (owner approval)" : to === "staged" ? "Stage (snapshot + preview)" : `Move to ${to}`}</button></form>`;
  }).join(" ");
  const lifecycle = `<h3>Lifecycle</h3><p>Status: <strong>${escapeHtml(store.status)}</strong> · draft → configured → tested → staged → live → (paused | archived). Going live and archiving are the owner's explicit yes — this button is that yes, and it is audited. Moving to tested runs the QA suite and refuses if any check fails.</p><p>${transitions || "No transitions from this status."}</p>${store.status === "live" || store.status === "active" ? `<p><form method="post" action="/admin/stores/${store.id}/publish" style="display:inline"><button type="submit">Republish (new revision, stays live)</button></form> <form method="post" action="/admin/stores/${store.id}/rollback" style="display:inline"><button type="submit">Roll back to previous revision (owner approval)</button></form></p>` : ""}`;
  const domainsSection = `<h3>Domains &amp; SSL</h3>
<p>DNS is your action — this engine only tracks what it can verify. Verifying fetches the store's public URL and proves the right store answered; a 200 over https proves the certificate, over http the certificate stays unknown, never claimed.</p>
${table(["Hostname", "Primary", "Mapping verified", "Certificate", "Checked", ""], (await client.query("SELECT id, hostname, is_primary, verified_at FROM domains WHERE store_id = $1 ORDER BY is_primary DESC, hostname", [store.id])).rows.map((d) => {
  const st = domainStatus.find((x) => x.domain_id === d.id);
  return [escapeHtml(d.hostname), d.is_primary ? "yes" : "no", st ? (st.mapping_verified ? "yes" : "no") : "—", st ? escapeHtml(st.cert_status) : "—", st ? escapeHtml(String(st.checked_at).slice(0, 19)) : "—", `<form method="post" action="/admin/stores/${store.id}/domains/${d.id}/verify" style="display:inline"><input name="probe_url" value="https://${escapeHtml(d.hostname)}/" size="28"><button type="submit">Verify</button></form>`];
}))}`;
  const pspSection = `<h3>Payments (per store)</h3>
<p>Keys are vault refs only — never paste a key here. Live mode needs your explicit yes (tick the confirmation).</p>
<form method="post" action="/admin/stores/${store.id}/psp"><label>Provider <input name="provider" value="test" required></label> <label>Mode <select name="mode"><option value="test">test</option><option value="live">live</option></select></label> <label>Vault ref <input name="vault_ref" value="vault://test/psp" required></label> <label><input type="checkbox" name="confirm_live" value="yes"> I approve connecting a live payment provider</label> <button type="submit">Save PSP config</button></form>
${table(["Provider", "Mode", "Vault ref", "Status", ""], pspConfigs.map((c) => [escapeHtml(c.provider), escapeHtml(c.mode), escapeHtml(c.vault_ref), escapeHtml(c.status), c.status === "draft" || c.status === "disabled" ? `<form method="post" action="/admin/stores/${store.id}/psp/${c.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : `<form method="post" action="/admin/stores/${store.id}/psp/${c.id}/disable" style="display:inline"><button type="submit">Disable</button></form>`]))}`;
  const seoSection = `<h3>SEO checklist</h3>
<p>Each item is computed from the store's real data, never from a claim. <form method="post" action="/admin/stores/${store.id}/seo" style="display:inline"><button type="submit">Run SEO checklist</button></form></p>
${table(["Item", "Status", "Evidence"], seoChecks.map((c) => [escapeHtml(c.item), escapeHtml(c.status), escapeHtml(JSON.stringify(c.evidence))]))}`;
  const policySection = `<h3>Policies</h3>
<p>Policies are generated from templates + the store's real facts. A fact you do not supply is named, never guessed — and a policy with missing facts can never be published.</p>
<form method="post" action="/admin/stores/${store.id}/policies"><label>Kind <select name="kind"><option value="privacy">privacy</option><option value="returns">returns</option><option value="shipping">shipping</option><option value="terms">terms</option></select></label> <label>Contact email <input name="contact_email" required></label> <label>Returns window (days) <input name="returns_window_days" type="number" value="30"></label> <label>Ships to (comma-separated) <input name="shipping_countries" value="US, IN"></label> <button type="submit">Generate policy</button></form>
${table(["Kind", "Status", "Missing facts", ""], policies.map((p) => [escapeHtml(p.kind), escapeHtml(p.status), escapeHtml((p.facts?.missing ?? []).join(", ") || "—"), p.status === "draft" ? `<form method="post" action="/admin/stores/${store.id}/policies/${p.id}/approve" style="display:inline"><button type="submit">Approve</button></form>` : p.status === "approved" ? `<form method="post" action="/admin/stores/${store.id}/policies/${p.id}/publish" style="display:inline"><button type="submit">Publish (owner approval)</button></form>` : `<form method="post" action="/admin/stores/${store.id}/policies/${p.id}/unpublish" style="display:inline"><button type="submit">Unpublish</button></form>`]))}`;
  const qaSection = `<h3>Per-store QA</h3>
<p>Eight checks: renders, checkout, offers, SEO, policies, payment, localization, isolation. A single failed check blocks the move to tested and opens a high-severity incident with the evidence. <form method="post" action="/admin/stores/${store.id}/qa" style="display:inline"><button type="submit">Run QA now</button></form></p>
${table(["Run", "Status", "Failed checks"], qaRuns.map((r) => [escapeHtml(String(r.created_at).slice(0, 19)), escapeHtml(r.status), escapeHtml((r.checks ?? []).filter((c) => !c.pass).map((c) => c.check).join(", ") || "—")]))}
<h3>Revisions</h3>
${table(["#", "Status", "Note", "Published at"], revisions.map((r) => [String(r.revision_number), escapeHtml(r.status), escapeHtml(r.note ?? ""), r.published_at ? escapeHtml(String(r.published_at).slice(0, 19)) : "—"]))}
<h3>Locales</h3>
<p>Enabled locales: ${locales.length ? locales.map((l) => `${escapeHtml(l.locale)}${l.is_default ? " (default)" : ""}`).join(", ") : "none — the store renders in its default locale"}. A locale the translations system does not know fails the QA localization check.</p>`;
  const financeSection = `<h3>Finances (per store)</h3>
<p>Daily Truth rollups for this store only — revenue and profit from complete order margins, never zero for an unknown. The latest reconciliation run is org-wide; the store's own rows are below.</p>
${finance.latestRun ? `<p>Latest reconciliation: <strong>${escapeHtml(finance.latestRun.status)}</strong> on ${escapeHtml(String(finance.latestRun.date).slice(0, 10))} (${escapeHtml(finance.latestRun.currency)}) — ${finance.latestRun.orders_matched}/${finance.latestRun.orders_checked} orders matched, variance ${finance.latestRun.variance_minor} minor.</p>` : "<p>No reconciliation run yet.</p>"}
${table(["Date", "Revenue", "Profit", "Orders", "Unknowns"], finance.dailyTruth.map((t) => [escapeHtml(String(t.date).slice(0, 10)), `${t.revenue_minor} ${escapeHtml(t.currency)}`, `${t.profit_minor} ${escapeHtml(t.currency)}`, String(t.orders_count), String(t.unknowns_count)]))}
${table(["Supplier", "Date", "Revenue", "Profit"], finance.supplierTruth.map((t) => [escapeHtml(t.supplier_id ?? "—"), escapeHtml(String(t.date).slice(0, 10)), `${t.revenue_minor} ${escapeHtml(t.currency)}`, `${t.profit_minor} ${escapeHtml(t.currency)}`]))}`;
  const budgetsSection = `<h3>Marketing budgets (per store)</h3>
<p>A budget is a cap, not a warning: while an active budget is spent, a new campaign launch — or activating a paused one — is refused. Spend is read from real ad rows; a channel with no spend source reports unknown, never zero, and never blocks.</p>
<form method="post" action="/admin/stores/${store.id}/budgets"><label>Channel <select name="channel"><option value="ads">ads</option><option value="influencer">influencer</option><option value="email">email</option><option value="other">other</option></select></label> <label>Cap (minor) <input name="cap_minor" type="number" min="0" value="100000" required></label> <label>Period <select name="period"><option value="daily">daily</option><option value="weekly">weekly</option><option value="monthly" selected>monthly</option></select></label> <button type="submit">Save budget</button></form>
${table(["Channel", "Period", "Cap", "Spent", "Status", ""], budgets.map((b) => {
    const check = finance.budgetChecks.find((c) => c.budget.id === b.id);
    return [escapeHtml(b.channel), escapeHtml(b.period), String(b.cap_minor), check ? (check.spentMinor === null ? "unknown" : String(check.spentMinor)) : "—", escapeHtml(b.status), b.status === "draft" || b.status === "paused" ? `<form method="post" action="/admin/stores/${store.id}/budgets/${b.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : `<form method="post" action="/admin/stores/${store.id}/budgets/${b.id}/pause" style="display:inline"><button type="submit">Pause</button></form>`];
  }))}`;
  const isolationSection = `<h3>Customer isolation</h3>
<p>A probe creates a customer + session for this store, proves the session resolves to this store and never the other, and proves the other store's account query returns no orders — then deletes the probe rows. ${otherStores.length ? "Pick a second store to probe against:" : "Add a second store to run a probe."}</p>
${otherStores.length ? `<form method="post" action="/admin/stores/${store.id}/isolation"><label>Other store <select name="other_store_id">${otherStores.map((o) => `<option value="${o.id}">${escapeHtml(o.name)}</option>`).join("")}</select></label> <button type="submit">Run isolation probe</button></form>` : ""}
${table(["Probed against", "Result", "Evidence", "When"], probes.map((r) => [escapeHtml(otherStores.find((o) => o.id === r.other_store_id)?.name ?? r.other_store_id), escapeHtml(r.result), escapeHtml(JSON.stringify(r.evidence)), escapeHtml(String(r.created_at).slice(0, 19))]))}`;
  const brandKits = `<h3>Brand kits</h3>
<form method="post" action="/admin/stores/${store.id}/brand-kits"><label>Names (comma-separated) <input name="names" required></label> <label>Story <input name="story" required></label> <label>Primary color <input name="primary" value="#111827"></label> <label>Accent color <input name="accent" value="#2563eb"></label> <label>Voice <input name="voice"></label> <button type="submit">Create brand kit</button></form>
${table(["Names", "Status", ""], kits.map((k) => [escapeHtml(k.names.join(", ")), escapeHtml(k.status), k.status === "draft" ? `<form method="post" action="/admin/stores/${store.id}/brand-kits/${k.id}/approve" style="display:inline"><button type="submit">Approve</button></form>` : k.status === "approved" ? `<form method="post" action="/admin/stores/${store.id}/brand-kits/${k.id}/apply" style="display:inline"><button type="submit">Apply (saves theme + story page)</button></form>` : ""] ))}`;
  const pageBuilder = `<h3>Pages</h3>
<p>Sections are JSON: [{"type":"hero","content":{"heading":"…","subheading":"…"}},{"type":"story","content":{"title":"…","body":"…"}},{"type":"collection_grid","content":{"collectionSlug":"…"}},{"type":"product_feature","content":{"productSlug":"…"}},{"type":"faq","content":{"items":[{"q":"…","a":"…"}]}}]. A section that names a collection or product that does not exist renders as a named placeholder, never an invented product.</p>
<form method="post" action="/admin/stores/${store.id}/pages"><label>Slug <input name="slug" required></label> <label>Title <input name="title" required></label> <label>Sections (JSON) <input name="sections" required></label> <button type="submit">Create page</button></form>
${table(["Slug", "Title", "Status", ""], pages.map((pg) => [escapeHtml(pg.slug), escapeHtml(pg.title), escapeHtml(pg.status), pg.status === "draft" ? `<form method="post" action="/admin/stores/${store.id}/pages/${pg.id}/publish" style="display:inline"><button type="submit">Publish</button></form>` : `<form method="post" action="/admin/stores/${store.id}/pages/${pg.id}/unpublish" style="display:inline"><button type="submit">Unpublish</button></form>`]))}`;
  const themeLibrary = `<h3>Theme library</h3>
<form method="post" action="/admin/themes"><label>Name <input name="name" required></label> <label>Primary <input name="primary" value="#111827"></label> <label>Accent <input name="accent" value="#2563eb"></label> <button type="submit">Save library theme</button></form>
${table(["Theme", ""], themes.map((t) => [escapeHtml(t.name), `<form method="post" action="/admin/stores/${store.id}/theme" style="display:inline"><input type="hidden" name="library_theme_id" value="${t.id}"><button type="submit">Apply to this store</button></form>`]))}`;
  const { rows: products } = await client.query(
    `SELECT p.slug, p.name, p.status, (SELECT COUNT(*)::int FROM product_variants v WHERE v.product_id = p.id) AS variants
       FROM products p WHERE p.store_id = $1 ORDER BY p.name LIMIT 20`,
    [store.id],
  );
  const { rows: orders } = await client.query(
    "SELECT order_number, total_minor, currency, status FROM merchant_orders WHERE store_id = $1 ORDER BY created_at DESC LIMIT 10",
    [store.id],
  );
  const body = `
<p>Slug: ${escapeHtml(store.slug)} · Currency: ${escapeHtml(store.default_currency)}</p>
<h3>Products</h3>
${table(
  ["Product", "Status", "Variants"],
  products.map((p) => [escapeHtml(p.name), escapeHtml(p.status), String(p.variants)]),
)}
<h3>Recent orders</h3>
${table(
  ["Order", "Total", "Status"],
  orders.map((o) => [escapeHtml(o.order_number), formatPrice(o.total_minor, o.currency), escapeHtml(o.status)]),
)}
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${lifecycle}
${domainsSection}
${pspSection}
${seoSection}
${policySection}
${qaSection}
${financeSection}
${budgetsSection}
${isolationSection}
${brandKits}
${pageBuilder}
${themeLibrary}`;
  return { status: 200, html: renderAdminPage({ orgName, title: store.name, body }) };
}

async function b2bPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const { rows: companies } = await client.query(
    `SELECT c.*, s.name AS store_name FROM b2b_companies c JOIN stores s ON s.id = c.store_id ORDER BY c.name`,
    [],
  );
  const agents = await listSalesAgents(client, orgId);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h2>Companies</h2>
<p>B2B customers are companies, isolated from D2C customers by RLS — a company is never a customers row. A company starts pending; only an active company can raise an RFQ.</p>
<form method="post" action="/admin/b2b/companies"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}">${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Name <input name="name" required></label> <label>Tax ID <input name="tax_id"></label> <label>Tier <input name="tier"></label> <label>Credit limit (minor) <input name="credit_limit_minor" type="number" min="0" value="1000000"></label> <label>Terms <select name="payment_terms"><option value="advance">advance</option><option value="net-15">net-15</option><option value="net-30" selected>net-30</option><option value="net-45">net-45</option><option value="net-60">net-60</option></select></label> <button type="submit">Create company</button></form>
${table(["Company", "Store", "Status", "Terms", "Credit limit"], companies.map((c) => [`<a href="/admin/b2b/companies/${c.id}">${escapeHtml(c.name)}</a>`, escapeHtml(c.store_name), escapeHtml(c.status), escapeHtml(c.payment_terms), String(c.credit_limit_minor)]))}
<h2>Sales agents</h2>
<p>Agents own company accounts and earn commission from realised margin only, never from revenue.</p>
<form method="post" action="/admin/b2b/agents"><label>Name <input name="name" required></label> <label>Email <input name="email" required></label> <button type="submit">Create agent</button></form>
${table(["Agent", "Email", "Status", "Companies"], agents.map((a) => [escapeHtml(a.name), escapeHtml(a.email), escapeHtml(a.status), "—"]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "B2B", body }) };
}

async function b2bCompanyPage(client, orgId, companyId, error = null) {
  const orgName = await getOrgName(client, orgId);
  let company;
  try {
    company = await getCompany(client, orgId, companyId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Company not found", body: "<p>This company does not exist in your org.</p>" }) };
  }
  const contacts = await listCompanyContacts(client, orgId, company.id);
  const priceLists = await listPriceLists(client, orgId, company.store_id);
  const rfqs = await listRfqs(client, orgId, company.id);
  const quotations = await listQuotations(client, orgId, company.id);
  const pos = await listPurchaseOrders(client, orgId, company.id);
  const outstanding = await getCompanyOutstanding(client, orgId, company.id);
  const agents = await listSalesAgents(client, orgId);
  const { rows: variants } = await client.query(
    `SELECT v.id, v.sku, p.name FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1 ORDER BY p.name LIMIT 50`,
    [company.store_id],
  );
  const statusActions = {
    pending: [["approve", "Approve"], ["reject", "Reject"]],
    active: [["suspend", "Suspend"]],
    suspended: [["approve", "Reactivate"]],
    rejected: [],
  }[company.status] ?? [];
  const priceListItems = {};
  for (const list of priceLists) priceListItems[list.id] = await listPriceListItems(client, orgId, list.id);
  const commissions = [];
  for (const agent of agents) {
    for (const commission of await listAgentCommissions(client, orgId, agent.id, { limit: 20 })) {
      if (commission.company_id === company.id) commissions.push({ ...commission, agentName: agent.name });
    }
  }
  const body = `
<p>Status: <strong>${escapeHtml(company.status)}</strong> · Terms: ${escapeHtml(company.payment_terms)} · Credit limit: ${company.credit_limit_minor} minor · Outstanding (unpaid approved/fulfilled POs): <strong>${outstanding.outstandingMinor}</strong> minor${outstanding.overdue.length ? ` · <strong>OVERDUE: ${outstanding.overdue.map((o) => `${escapeHtml(o.poNumber)} (due ${escapeHtml(String(o.dueDate).slice(0, 10))})`).join(", ")}</strong> — overdue terms block new PO approvals until cleared` : ""}</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p>${statusActions.map(([action, label]) => `<form method="post" action="/admin/b2b/companies/${company.id}/${action}" style="display:inline"><button type="submit">${label}</button></form>`).join(" ") || "No actions from this status."}</p>
<h3>Contacts</h3>
<form method="post" action="/admin/b2b/companies/${company.id}/contacts"><label>Name <input name="name" required></label> <label>Email <input name="email" required></label> <label>Phone <input name="phone"></label> <label>Role <input name="role"></label> <label><input type="checkbox" name="is_primary" value="yes"> Primary</label> <button type="submit">Add contact</button></form>
${table(["Name", "Email", "Role", "Primary"], contacts.map((ct) => [escapeHtml(ct.name), escapeHtml(ct.email), escapeHtml(ct.role ?? "—"), ct.is_primary ? "yes" : "no"]))}
<h3>Price lists</h3>
<p>A list is for this company or for a tier — never both. Prices below the margin floor are refused.</p>
<form method="post" action="/admin/b2b/companies/${company.id}/price-lists"><label>Name <input name="name" required></label> <label>Scope <select name="scope"><option value="company">this company</option><option value="tier">tier</option></select></label> <label>Tier (if tier scope) <input name="tier"></label> <button type="submit">Create price list</button></form>
${table(["List", "Scope", "Status", "Items", ""], priceLists.map((l) => [escapeHtml(l.name), l.company_id ? "company" : `tier ${escapeHtml(l.tier ?? "")}`, escapeHtml(l.status), priceListItems[l.id].map((i) => `${escapeHtml(i.variant_id.slice(0, 8))}: ${i.price_minor} (MOQ ${i.moq})`).join("; ") || "—", l.status === "draft" ? `<form method="post" action="/admin/b2b/price-lists/${l.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : l.status === "active" ? `<form method="post" action="/admin/b2b/price-lists/${l.id}/archive" style="display:inline"><button type="submit">Archive</button></form>` : ""]))}
${priceLists.filter((l) => l.status !== "archived").map((l) => `<form method="post" action="/admin/b2b/price-lists/${l.id}/items"><input type="hidden" name="company_id" value="${company.id}"><label>List ${escapeHtml(l.name)} — variant <select name="variant_id">${variants.map((v) => `<option value="${v.id}">${escapeHtml(v.name)} (${escapeHtml(v.sku)})</option>`).join("")}</select></label> <label>Price (minor) <input name="price_minor" type="number" min="0" required></label> <label>MOQ <input name="moq" type="number" min="1" value="1"></label> <button type="submit">Set price</button></form>`).join("")}
<h3>RFQs</h3>
<form method="post" action="/admin/b2b/companies/${company.id}/rfqs"><label>Variant <select name="variant_id">${variants.map((v) => `<option value="${v.id}">${escapeHtml(v.name)} (${escapeHtml(v.sku)})</option>`).join("")}</select></label> <label>Quantity <input name="quantity" type="number" min="1" value="10" required></label> <button type="submit">Raise RFQ</button></form>
${table(["RFQ", "Status", "Items", ""], rfqs.map((r) => [escapeHtml(r.id.slice(0, 8)), escapeHtml(r.status), escapeHtml(JSON.stringify(r.items)), r.status === "draft" ? `<form method="post" action="/admin/b2b/rfqs/${r.id}/submit" style="display:inline"><button type="submit">Submit</button></form>` : ""]))}
<h3>Quotations</h3>
<p>A quotation is priced from the effective company price with the real landed cost and the margin floor; the line names which list applied. Valid-until must be a future date.</p>
${table(["Quotation", "Status", "Total", "Valid until", ""], quotations.map((q) => [escapeHtml(q.id.slice(0, 8)), escapeHtml(q.status), String(q.total_minor), escapeHtml(String(q.valid_until).slice(0, 10)), q.status === "draft" ? `<form method="post" action="/admin/b2b/quotations/${q.id}/send" style="display:inline"><button type="submit">Send</button></form>` : q.status === "sent" ? `<form method="post" action="/admin/b2b/quotations/${q.id}/accept" style="display:inline"><button type="submit">Accept</button></form> <form method="post" action="/admin/b2b/quotations/${q.id}/decline" style="display:inline"><button type="submit">Decline</button></form>` : q.status === "accepted" ? `<form method="post" action="/admin/b2b/quotations/${q.id}/purchase-orders" style="display:inline"><button type="submit">Create purchase order</button></form>` : ""]))}
${rfqs.filter((r) => r.status === "submitted").map((r) => `<form method="post" action="/admin/b2b/rfqs/${r.id}/quotations"><label>RFQ ${escapeHtml(r.id.slice(0, 8))} — valid until <input name="valid_until" type="date" required></label> <button type="submit">Create quotation</button></form>`).join("")}
<h3>Purchase orders</h3>
<p>Approving a PO sets its due date from the payment terms and checks the overdue gate and the credit limit. Converting an approved PO creates the merchant order through the single order book — no D2C customer row is created.</p>
${table(["PO", "Status", "Terms", "Due", "Total", "Order", ""], pos.map((p) => [escapeHtml(p.po_number), escapeHtml(p.status), escapeHtml(p.payment_terms), p.due_date ? escapeHtml(String(p.due_date).slice(0, 10)) : "—", String(p.total_minor), p.order_id ? escapeHtml(p.order_id.slice(0, 8)) : "—", p.status === "draft" ? `<form method="post" action="/admin/b2b/purchase-orders/${p.id}/submit" style="display:inline"><button type="submit">Submit</button></form>` : p.status === "submitted" ? `<form method="post" action="/admin/b2b/purchase-orders/${p.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/b2b/purchase-orders/${p.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : p.status === "approved" ? `<form method="post" action="/admin/b2b/purchase-orders/${p.id}/convert" style="display:inline"><button type="submit">Convert to order</button></form> <form method="post" action="/admin/b2b/purchase-orders/${p.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : ""]))}
<h3>Sales agents</h3>
<form method="post" action="/admin/b2b/companies/${company.id}/assign-agent"><label>Agent <select name="agent_id">${agents.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join("")}</select></label> <button type="submit">Assign agent</button></form>
${table(["Agent", "Margin", "Commission", "Rate", "Status", ""], commissions.map((cm) => [escapeHtml(cm.agentName), String(cm.margin_minor), String(cm.commission_minor), `${cm.rate_bps} bps`, escapeHtml(cm.status), cm.status === "pending" ? `<form method="post" action="/admin/b2b/commissions/${cm.id}/pay" style="display:inline"><button type="submit">Mark paid</button></form>` : ""]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: company.name, body }) };
}

async function createCompanyRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const company = await createCompany(client, orgId, form.get("store_id") ?? "", { name: form.get("name") ?? "", taxId: form.get("tax_id") || null, tier: form.get("tier") || null, creditLimitMinor: Number(form.get("credit_limit_minor") ?? 0), paymentTerms: form.get("payment_terms") ?? "net-30" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company", entityId: company.id, action: "b2b_company_created", details: { name: company.name, storeId: company.store_id }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${company.id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function companyActionRoute(client, orgId, { companyId, action, memberId, traceId }) {
  try {
    const fn = { approve: approveCompany, reject: rejectCompany, suspend: suspendCompany }[action];
    const company = await fn(client, orgId, companyId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company", entityId: company.id, action: `b2b_company_${action}d`, details: { status: company.status }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${companyId}` };
  } catch (err) {
    return b2bCompanyPage(client, orgId, companyId, err.message);
  }
}

async function addContactRoute(client, orgId, { companyId, form, memberId, traceId }) {
  try {
    const contact = await addCompanyContact(client, orgId, companyId, { name: form.get("name") ?? "", email: form.get("email") ?? "", phone: form.get("phone") || null, role: form.get("role") || null, isPrimary: form.get("is_primary") === "yes" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company", entityId: companyId, action: "b2b_contact_added", details: { contactId: contact.id, email: contact.email }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${companyId}` };
  } catch (err) {
    return b2bCompanyPage(client, orgId, companyId, err.message);
  }
}

async function createPriceListRoute(client, orgId, { companyId, form, memberId, traceId }) {
  try {
    const scope = form.get("scope") ?? "company";
    const list = await createPriceList(client, orgId, (await getCompany(client, orgId, companyId)).store_id, { companyId: scope === "company" ? companyId : null, tier: scope === "tier" ? (form.get("tier") || null) : null, name: form.get("name") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company", entityId: companyId, action: "b2b_price_list_created", details: { priceListId: list.id, scope }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${companyId}` };
  } catch (err) {
    return b2bCompanyPage(client, orgId, companyId, err.message);
  }
}

async function priceListItemRoute(client, orgId, { priceListId, form, memberId, traceId }) {
  try {
    const item = await setPriceListItem(client, orgId, priceListId, { variantId: form.get("variant_id") ?? "", priceMinor: Number(form.get("price_minor")), moq: Number(form.get("moq") ?? 1) });
    const companyId = form.get("company_id") ?? "";
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_price_list", entityId: priceListId, action: "b2b_price_list_item_set", details: { variantId: item.variant_id, priceMinor: item.price_minor, moq: item.moq }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${companyId}` };
  } catch (err) {
    const companyId = form.get("company_id") ?? "";
    return companyId ? b2bCompanyPage(client, orgId, companyId, err.message) : b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function priceListActionRoute(client, orgId, { priceListId, action, memberId, traceId }) {
  try {
    const list = action === "activate" ? await activatePriceList(client, orgId, priceListId) : await archivePriceList(client, orgId, priceListId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_price_list", entityId: priceListId, action: `b2b_price_list_${action}d`, details: { status: list.status }, traceId });
    const companyId = list.company_id ?? "";
    return { status: 303, redirect: companyId ? `/admin/b2b/companies/${companyId}` : "/admin/b2b" };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createRfqRoute(client, orgId, { companyId, form, memberId, traceId }) {
  try {
    const company = await getCompany(client, orgId, companyId);
    const rfq = await createRfq(client, orgId, company.store_id, companyId, { items: [{ variantId: form.get("variant_id") ?? "", quantity: Number(form.get("quantity")) }] });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company", entityId: companyId, action: "b2b_rfq_created", details: { rfqId: rfq.id }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${companyId}` };
  } catch (err) {
    return b2bCompanyPage(client, orgId, companyId, err.message);
  }
}

async function rfqActionRoute(client, orgId, { rfqId, action, memberId, traceId }) {
  try {
    const rfq = action === "submit" ? await submitRfq(client, orgId, rfqId) : await declineRfq(client, orgId, rfqId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_rfq", entityId: rfqId, action: `b2b_rfq_${action}ted`, details: { status: rfq.status }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${rfq.company_id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createQuotationRoute(client, orgId, { rfqId, form, memberId, traceId }) {
  try {
    const quote = await createQuotation(client, orgId, rfqId, { validUntil: form.get("valid_until") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_rfq", entityId: rfqId, action: "b2b_quotation_created", details: { quotationId: quote.id, totalMinor: quote.total_minor }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${quote.company_id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function quotationActionRoute(client, orgId, { quotationId, action, memberId, traceId }) {
  try {
    const fn = { send: sendQuotation, accept: acceptQuotation, decline: declineQuotation }[action];
    const quote = await fn(client, orgId, quotationId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_quotation", entityId: quotationId, action: `b2b_quotation_${action}ed`, details: { status: quote.status }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${quote.company_id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createPurchaseOrderRoute(client, orgId, { quotationId, memberId, traceId }) {
  try {
    const { rows: [quote] } = await client.query("SELECT company_id, store_id FROM b2b_quotations WHERE id = $1", [quotationId]);
    if (!quote) throw new Error("no such quotation");
    const po = await createPurchaseOrder(client, orgId, { quotationId, companyId: quote.company_id, storeId: quote.store_id });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_purchase_order", entityId: po.id, action: "b2b_purchase_order_created", details: { poNumber: po.po_number, totalMinor: po.total_minor }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${quote.company_id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function poActionRoute(client, orgId, { poId, action, memberId, traceId }) {
  try {
    let po;
    if (action === "submit") po = await submitPurchaseOrder(client, orgId, poId);
    else if (action === "approve") po = await approvePurchaseOrder(client, orgId, poId);
    else if (action === "reject") po = await rejectPurchaseOrder(client, orgId, poId);
    else if (action === "cancel") po = await cancelPurchaseOrder(client, orgId, poId);
    else {
      const { orderId, orderNumber } = await convertPurchaseOrderToOrder(client, orgId, poId);
      po = { company_id: (await client.query("SELECT company_id FROM b2b_purchase_orders WHERE id = $1", [poId])).rows[0].company_id };
      await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_purchase_order", entityId: poId, action: "b2b_purchase_order_converted", details: { orderId, orderNumber }, traceId });
      return { status: 303, redirect: `/admin/b2b/companies/${po.company_id}` };
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_purchase_order", entityId: poId, action: `b2b_purchase_order_${action}d`, details: { status: po.status }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${po.company_id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createAgentRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const agent = await createSalesAgent(client, orgId, { name: form.get("name") ?? "", email: form.get("email") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_agent", entityId: agent.id, action: "b2b_agent_created", details: { name: agent.name }, traceId });
    return { status: 303, redirect: "/admin/b2b" };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function assignAgentRoute(client, orgId, { companyId, form, memberId, traceId }) {
  try {
    await assignAgentToCompany(client, orgId, form.get("agent_id") ?? "", companyId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_company", entityId: companyId, action: "b2b_agent_assigned", details: { agentId: form.get("agent_id") ?? "" }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${companyId}` };
  } catch (err) {
    return b2bCompanyPage(client, orgId, companyId, err.message);
  }
}

async function payCommissionRoute(client, orgId, { commissionId, memberId, traceId }) {
  try {
    const commission = await markCommissionPaid(client, orgId, commissionId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "b2b_commission", entityId: commissionId, action: "b2b_commission_paid", details: { commissionMinor: commission.commission_minor }, traceId });
    return { status: 303, redirect: `/admin/b2b/companies/${commission.company_id}` };
  } catch (err) {
    return b2bPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function productsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const status = url.searchParams.get("status") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND p.store_id = $${args.length}`;
  }
  if (status === "active" || status === "draft") {
    args.push(status);
    where += ` AND p.status = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.name, p.status, s.name AS store_name,
            (SELECT COUNT(*)::int FROM product_variants v WHERE v.product_id = p.id) AS variants,
            (SELECT MIN(price_minor) FROM product_variants v WHERE v.product_id = p.id) AS min_price,
            s.default_currency AS currency
       FROM products p JOIN stores s ON s.id = p.store_id
      WHERE 1 = 1${where} ORDER BY s.name, p.name LIMIT 100`,
    args,
  );
  // Latest catalog-quality score per product (Wave 0061): the score
  // plus the failing dimensions named. A product never scored says
  // so — it is not given a zero.
  const productRows = [];
  for (const p of rows) {
    const latest = await getProductScore(client, orgId, p.id);
    const gaps = latest ? worstDimensions(latest.dimensions) : [];
    productRows.push([
      escapeHtml(p.name),
      escapeHtml(p.store_name),
      escapeHtml(p.status),
      String(p.variants),
      p.min_price === null ? "—" : formatPrice(p.min_price, p.currency),
      latest
        ? `${latest.score}/100${gaps.length === 0 ? "" : ` — worst: ${escapeHtml(gaps.join(", "))}`}`
        : "not scored yet",
    ]);
  }
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Product", "Store", "Status", "Variants", "From", "Catalog score"],
  productRows,
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Products", body }) };
}

async function sizeChartsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND sc.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT sc.id, sc.name, sc.source, sc.status, s.name AS store_name, c.title AS category_title
       FROM size_charts sc JOIN stores s ON s.id = sc.store_id
       LEFT JOIN collections c ON c.id = sc.category_id
      WHERE 1 = 1${where} ORDER BY s.name, sc.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/size-charts/new${storeId ? `?store=${storeId}` : ""}">New size chart</a></p>
${table(
  ["Name", "Store", "Category", "Source", "Status", ""],
  rows.map((c) => [
    escapeHtml(c.name),
    escapeHtml(c.store_name),
    escapeHtml(c.category_title ?? "—"),
    escapeHtml(c.source),
    escapeHtml(c.status),
    `<a href="/admin/size-charts/${c.id}">Open</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Size charts", body }) };
}

async function newSizeChartPage(client, orgId, url, error = null, values = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New size chart", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const { rows: categories } = await client.query(
    "SELECT id, title, store_id FROM collections WHERE kind = 'category' ORDER BY store_id, title",
  );
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/size-charts">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Name <input type="text" name="name" value="${escapeHtml(values.name ?? "")}" size="40"></label></p>
<p><label>Category <select name="category_id"><option value="">— no category (product override only) —</option>${categories.map((c) => `<option value="${c.id}"${c.id === values.category_id ? " selected" : ""}>${escapeHtml(c.title)}</option>`).join("")}</select></label></p>
<p><label>Rows — one size per line, like <code>M | chest_cm=96, length_cm=68</code><br><textarea name="rows" rows="6" cols="80">${escapeHtml(values.rows ?? "")}</textarea></label></p>
<p><label><input type="checkbox" name="ai_draft" value="1"${values.ai_draft ? " checked" : ""}> Draft with AI — the AI suggests which sizes and measurements to list; the numbers stay yours</label></p>
<p><button type="submit">Create draft</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New size chart", body }) };
}

async function createSizeChartRoute(client, orgId, memberId, url, form, traceId) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = form.get("store_id") ?? "";
  const name = (form.get("name") ?? "").trim();
  const categoryId = form.get("category_id") || null;
  const rowsText = form.get("rows") ?? "";
  const withAi = form.get("ai_draft") === "1";
  const values = { name, category_id: categoryId, rows: rowsText, ai_draft: withAi };
  const store = stores.find((s) => s.id === storeId);
  if (!store) return newSizeChartPage(client, orgId, url, "Pick a store first.", values);
  if (!name) return newSizeChartPage(client, orgId, url, "Give the chart a name.", values);
  if (categoryId) {
    const { rows: [cat] } = await client.query("SELECT id FROM collections WHERE id = $1 AND store_id = $2 AND kind = 'category'", [categoryId, storeId]);
    if (!cat) return newSizeChartPage(client, orgId, url, "That category does not belong to this store.", values);
  }
  const parsed = parseSizeChartRows(rowsText);
  if (!parsed.ok) return newSizeChartPage(client, orgId, url, parsed.error, values);
  let chart;
  try {
    if (withAi) {
      ({ chart } = await draftSizeChartWithAi(client, orgId, { storeId, categoryId, name, rows: parsed.rows }));
    } else {
      chart = await createSizeChart(client, orgId, { storeId, categoryId, name, rows: parsed.rows });
    }
  } catch (err) {
    return newSizeChartPage(client, orgId, url, err.message, values);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "size_chart", entityId: chart.id,
    action: "size_chart_created", details: { name, source: withAi ? "ai_draft" : "manual" }, traceId,
  });
  return { status: 303, redirect: `/admin/size-charts/${chart.id}` };
}

async function sizeChartDetailPage(client, orgId, chartId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [chart] } = await client.query(
    `SELECT sc.*, s.name AS store_name, c.title AS category_title
       FROM size_charts sc JOIN stores s ON s.id = sc.store_id
       LEFT JOIN collections c ON c.id = sc.category_id
      WHERE sc.id = $1`,
    [chartId],
  );
  if (!chart) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This size chart does not exist.</p>" }) };
  }
  const { rows: rows } = await client.query(
    "SELECT size_label, measurements FROM size_chart_rows WHERE chart_id = $1 ORDER BY sort_order ASC, created_at ASC",
    [chartId],
  );
  const { rows: [assigned] } = await client.query(
    `SELECT p.slug FROM product_size_charts psc JOIN products p ON p.id = psc.product_id WHERE psc.chart_id = $1`,
    [chartId],
  );
  const transitions =
    chart.status === "draft"
      ? `<form method="post" action="/admin/size-charts/${chart.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/size-charts/${chart.id}/reject"><button type="submit">Reject</button></form>`
      : chart.status === "approved"
        ? `<form method="post" action="/admin/size-charts/${chart.id}/publish"><button type="submit">Publish</button></form> <form method="post" action="/admin/size-charts/${chart.id}/reject"><button type="submit">Reject</button></form>`
        : "";
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<h2>${escapeHtml(chart.name)}</h2>
<p>Store: ${escapeHtml(chart.store_name)} &middot; Category: ${escapeHtml(chart.category_title ?? "—")} &middot; Source: ${escapeHtml(chart.source)} &middot; Status: ${escapeHtml(chart.status)}</p>
${chart.ai_draft ? `<h3>AI suggestion</h3><p>${escapeHtml(chart.ai_draft)}</p>` : ""}
<h3>Measurements</h3>
${table(
  ["Size", "Measurements"],
  rows.map((r) => [
    escapeHtml(r.size_label),
    escapeHtml(Object.entries(r.measurements ?? {}).map(([k, v]) => `${k}=${v}`).join(", ")),
  ]),
)}
<h3>Product override</h3>
<p>${assigned ? `This chart is assigned to product <strong>${escapeHtml(assigned.slug)}</strong> (it wins over the category chart).` : "No product assigned — the chart applies through its category."}</p>
<form method="post" action="/admin/size-charts/${chart.id}/assign"><p><label>Product slug <input type="text" name="product_slug" size="30"></label> <button type="submit">Assign to product</button></p></form>
${transitions}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Size chart — ${chart.name}`, body }) };
}

async function transitionSizeChartRoute(client, orgId, memberId, chartId, toStatus, traceId) {
  const orgName = await getOrgName(client, orgId);
  const moved = await transitionSizeChart(client, chartId, toStatus);
  if (!moved) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This size chart cannot move that way.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "size_chart", entityId: chartId,
    action: `size_chart_${toStatus}`, details: { name: moved.name }, traceId,
  });
  return { status: 303, redirect: `/admin/size-charts/${chartId}` };
}

async function assignSizeChartRoute(client, orgId, memberId, chartId, form, traceId) {
  const orgName = await getOrgName(client, orgId);
  const slug = (form.get("product_slug") ?? "").trim();
  const { rows: [chart] } = await client.query("SELECT id, store_id FROM size_charts WHERE id = $1", [chartId]);
  if (!chart) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This size chart does not exist.</p>" }) };
  }
  const { rows: [product] } = await client.query("SELECT id FROM products WHERE slug = $1 AND store_id = $2", [slug, chart.store_id]);
  if (!product) {
    return sizeChartDetailPage(client, orgId, chartId, `No product with slug "${slug}" in this store.`);
  }
  await assignSizeChartToProduct(client, orgId, product.id, chartId);
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "size_chart", entityId: chartId,
    action: "size_chart_assigned", details: { product_slug: slug }, traceId,
  });
  return { status: 303, redirect: `/admin/size-charts/${chartId}` };
}

async function ordersPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND o.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT o.id, o.order_number, o.total_minor, o.currency, o.status, o.created_at, s.name AS store_name, c.email AS customer_email
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
       LEFT JOIN customers c ON c.id = o.customer_id
      WHERE 1 = 1${where} ORDER BY o.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Order", "Store", "Customer", "Total", "Status", "Placed", "Invoice"],
  rows.map((o) => [
    escapeHtml(o.order_number),
    escapeHtml(o.store_name),
    escapeHtml(o.customer_email ?? "—"),
    formatPrice(o.total_minor, o.currency),
    escapeHtml(o.status),
    escapeHtml(new Date(o.created_at).toISOString().slice(0, 10)),
    `<a href="/admin/orders/${o.id}/invoice">Invoice</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Orders", body }) };
}

async function adminInvoicePage(client, orgId, orderId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [order] } = await client.query(
    "SELECT id, store_id FROM merchant_orders WHERE id = $1",
    [orderId],
  );
  if (!order) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This order does not exist.</p>" }) };
  }
  const invoice = await getOrCreateInvoice(client, orgId, order.store_id, order.id);
  const full = await getInvoiceDetail(client, invoice.id);
  const voidForm =
    invoice.status === "issued"
      ? `<form method="post" action="/admin/orders/${order.id}/invoice/void"><p><button type="submit">Void this invoice</button></p></form>`
      : "";
  return { status: 200, html: renderInvoiceHtml({ ...full, extra: voidForm }) };
}

async function voidInvoiceRoute(client, orgId, memberId, orderId, traceId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [invoice] } = await client.query("SELECT id FROM invoices WHERE order_id = $1", [orderId]);
  if (!invoice) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This order has no invoice yet.</p>" }) };
  }
  const voided = await voidInvoice(client, invoice.id);
  if (!voided) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This invoice cannot be voided.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId,
    memberId,
    entityType: "invoice",
    entityId: invoice.id,
    action: "invoice_voided",
    details: { order_id: orderId, invoice_number: voided.invoice_number },
    traceId,
  });
  return { status: 303, redirect: `/admin/orders/${orderId}/invoice` };
}

async function aPlusPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND ac.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT ac.id, ac.status, ac.updated_at, s.name AS store_name, p.name AS product_name
       FROM ai_contents ac JOIN stores s ON s.id = ac.store_id
       LEFT JOIN products p ON p.id = ac.subject_id
      WHERE ac.kind = 'a_plus'${where} ORDER BY ac.updated_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/a-plus/new${storeId ? `?store=${storeId}` : ""}">New A+ content</a></p>
${table(
  ["Product", "Store", "Status", "Updated", ""],
  rows.map((c) => [
    escapeHtml(c.product_name ?? "—"),
    escapeHtml(c.store_name),
    escapeHtml(c.status),
    escapeHtml(new Date(c.updated_at).toISOString().slice(0, 10)),
    `<a href="/admin/a-plus/${c.id}">Open</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "A+ content", body }) };
}

async function newAPlusPage(client, orgId, url, error = null, values = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New A+ content", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/a-plus">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Product slug <input type="text" name="product_slug" value="${escapeHtml(values.product_slug ?? "")}" size="40"></label></p>
<p>The AI drafts the brand story from the product's real fields — name, description, brand, category, price, SKU. Every claim traces to a field; nothing is invented. The draft is born for your approval and never goes live on its own.</p>
<p><button type="submit">Draft A+ content</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New A+ content", body }) };
}

async function createAPlusRoute(client, orgId, memberId, url, form, traceId) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = form.get("store_id") ?? "";
  const productSlug = (form.get("product_slug") ?? "").trim();
  const values = { product_slug: productSlug };
  const store = stores.find((s) => s.id === storeId);
  if (!store) return newAPlusPage(client, orgId, url, "Pick a store first.", values);
  if (!productSlug) return newAPlusPage(client, orgId, url, "Give the product slug.", values);
  const { rows: [product] } = await client.query(
    "SELECT id, slug FROM products WHERE slug = $1 AND store_id = $2",
    [productSlug, storeId],
  );
  if (!product) return newAPlusPage(client, orgId, url, "No product with that slug in this store.", values);
  let content;
  try {
    ({ content } = await draftAPlusContent(client, orgId, { storeId, productId: product.id }));
  } catch (err) {
    return newAPlusPage(client, orgId, url, err.message, values);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "a_plus_content", entityId: content.id,
    action: "a_plus_drafted", details: { product_slug: productSlug }, traceId,
  });
  return { status: 303, redirect: `/admin/a-plus/${content.id}` };
}

async function aPlusDetailPage(client, orgId, contentId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [content] } = await client.query(
    `SELECT ac.*, p.name AS product_name, p.slug AS product_slug, s.name AS store_name
       FROM ai_contents ac JOIN stores s ON s.id = ac.store_id
       LEFT JOIN products p ON p.id = ac.subject_id
      WHERE ac.id = $1 AND ac.kind = 'a_plus'`,
    [contentId],
  );
  if (!content) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This A+ content does not exist.</p>" }) };
  }
  const { rows: [job] } = await client.query("SELECT id, status FROM ai_jobs WHERE id = $1", [content.job_id]);
  const parsed = aPlusBodySchema.safeParse(content.body);
  const preview = parsed.success ? renderAPlusSection({ body: parsed.data }) : "<p>This content cannot be rendered.</p>";
  const actions =
    content.status === "draft"
      ? `<form method="post" action="/admin/a-plus/${content.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/a-plus/${content.id}/reject"><button type="submit">Reject</button></form>`
      : content.status === "approved"
        ? `<form method="post" action="/admin/a-plus/${content.id}/publish"><button type="submit">Publish</button></form> <form method="post" action="/admin/a-plus/${content.id}/reject"><button type="submit">Reject</button></form>`
        : "";
  const body = `<p>Product: ${escapeHtml(content.product_name ?? "—")} (${escapeHtml(content.product_slug ?? "")}) &middot; Store: ${escapeHtml(content.store_name)} &middot; Status: ${escapeHtml(content.status)}</p>
<p>AI job: ${escapeHtml(job?.id ?? "—")} (${escapeHtml(job?.status ?? "—")})</p>
${parsed.success && parsed.data.aiNote ? `<p><strong>AI draft note:</strong> ${escapeHtml(parsed.data.aiNote)}</p>` : ""}
<h2>Preview (as it will render on the PDP)</h2>
${preview}
<p>${actions}</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "A+ content", body }) };
}

async function transitionAPlusRoute(client, orgId, memberId, contentId, toStatus, traceId) {
  const moved = await transitionAPlus(client, orgId, contentId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This A+ content cannot move to that status.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "a_plus_content", entityId: contentId,
    action: `a_plus_${toStatus}`, details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/a-plus/${contentId}` };
}

async function localesPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || "";
  const locales = storeId ? await listStoreLocales(client, storeId) : [];
  const enabled = new Set(locales.map((l) => l.locale));
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Language", "Default", ""],
  locales.map((l) => [
    escapeHtml(`${SUPPORTED_LOCALES.find((s) => s.code === l.locale)?.name ?? l.locale} (${l.locale})`),
    l.is_default ? "Default" : "—",
    l.is_default ? "" : `<form method="post" action="/admin/locales/${l.id}/default"><button type="submit">Make default</button></form>`,
  ]),
)}
<form method="post" action="/admin/locales">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label>
<label>Language <select name="locale">${SUPPORTED_LOCALES.filter((l) => !enabled.has(l.code)).map((l) => `<option value="${l.code}">${escapeHtml(l.name)} (${l.code})</option>`).join("")}</select></label>
<button type="submit">Enable language</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Languages", body }) };
}

async function enableLocaleRoute(client, orgId, memberId, form, traceId) {
  const storeId = form.get("store_id") ?? "";
  const locale = form.get("locale") ?? "";
  try {
    await enableLocale(client, orgId, storeId, locale);
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Languages", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "store_locale", entityId: storeId,
    action: "locale_enabled", details: { store_id: storeId, locale }, traceId,
  });
  return { status: 303, redirect: `/admin/locales?store=${storeId}` };
}

async function defaultLocaleRoute(client, orgId, memberId, localeId, traceId) {
  const { rows: [row] } = await client.query("SELECT store_id FROM store_locales WHERE id = $1", [localeId]);
  if (!row) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This language is not enabled.</p>" }) };
  }
  const moved = await setDefaultLocale(client, row.store_id, localeId);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This language is not enabled.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "store_locale", entityId: localeId,
    action: "locale_defaulted", details: { store_id: row.store_id, locale: moved.locale }, traceId,
  });
  return { status: 303, redirect: `/admin/locales?store=${row.store_id}` };
}

async function translationsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND t.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT t.id, t.subject_type, t.field, t.locale, t.status, t.updated_at, s.name AS store_name
       FROM translations t JOIN stores s ON s.id = t.store_id
      WHERE 1 = 1${where} ORDER BY t.updated_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/translations/new${storeId ? `?store=${storeId}` : ""}">New translation</a></p>
${table(
  ["Subject", "Field", "Language", "Store", "Status", "Updated", ""],
  rows.map((t) => [
    escapeHtml(t.subject_type),
    escapeHtml(t.field),
    escapeHtml(`${SUPPORTED_LOCALES.find((l) => l.code === t.locale)?.name ?? t.locale} (${t.locale})`),
    escapeHtml(t.store_name),
    escapeHtml(t.status),
    escapeHtml(new Date(t.updated_at).toISOString().slice(0, 10)),
    `<a href="/admin/translations/${t.id}">Open</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Translations", body }) };
}

async function newTranslationPage(client, orgId, url, error = null, values = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New translation", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const locales = await listStoreLocales(client, storeId);
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/translations">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Subject <select name="subject_type"><option value="product">Product</option><option value="collection">Collection</option><option value="page">Page</option><option value="post">Blog post</option></select></label>
<label>Slug <input type="text" name="subject_slug" value="${escapeHtml(values.subject_slug ?? "")}" size="30"></label></p>
<p><label>Field <select name="field"><option value="name">Name</option><option value="description">Description</option><option value="title">Title</option><option value="body">Body</option></select></label>
<label>Language <select name="locale">${locales.length === 0 ? `<option value="">— enable a language first —</option>` : locales.map((l) => `<option value="${l.locale}">${escapeHtml(SUPPORTED_LOCALES.find((s) => s.code === l.locale)?.name ?? l.locale)} (${l.locale})</option>`).join("")}</select></label></p>
<p>Machine translation is a draft until you approve it — a wrong translation on a product page is a wrong product.</p>
<p><button type="submit">Draft translation</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New translation", body }) };
}

const TRANSLATION_TABLES = { product: "products", collection: "collections", page: "pages", post: "posts" };

async function createTranslationRoute(client, orgId, memberId, url, form, traceId) {
  const stores = await getStores(client);
  const storeId = form.get("store_id") ?? "";
  const subjectType = form.get("subject_type") ?? "";
  const subjectSlug = (form.get("subject_slug") ?? "").trim();
  const field = form.get("field") ?? "";
  const locale = form.get("locale") ?? "";
  const values = { subject_slug: subjectSlug };
  const store = stores.find((s) => s.id === storeId);
  if (!store) return newTranslationPage(client, orgId, url, "Pick a store first.", values);
  const table = TRANSLATION_TABLES[subjectType];
  if (!table) return newTranslationPage(client, orgId, url, "Pick a subject type.", values);
  if (!subjectSlug) return newTranslationPage(client, orgId, url, "Give the subject slug.", values);
  const { rows: [subject] } = await client.query(
    `SELECT id FROM ${table} WHERE slug = $1 AND store_id = $2`,
    [subjectSlug, storeId],
  );
  if (!subject) return newTranslationPage(client, orgId, url, "No subject with that slug in this store.", values);
  let translation;
  try {
    ({ translation } = await draftTranslation(client, orgId, { storeId, subjectType, subjectId: subject.id, field, locale }));
  } catch (err) {
    return newTranslationPage(client, orgId, url, err.message, values);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "translation", entityId: translation.id,
    action: "translation_drafted", details: { subject_type: subjectType, field, locale }, traceId,
  });
  return { status: 303, redirect: `/admin/translations/${translation.id}` };
}

async function translationDetailPage(client, orgId, translationId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [t] } = await client.query(
    `SELECT t.*, s.name AS store_name FROM translations t JOIN stores s ON s.id = t.store_id WHERE t.id = $1`,
    [translationId],
  );
  if (!t) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This translation does not exist.</p>" }) };
  }
  const { rows: [job] } = await client.query("SELECT id, status FROM ai_jobs WHERE id = $1", [t.ai_job_id]);
  const actions =
    t.status === "draft"
      ? `<form method="post" action="/admin/translations/${t.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/translations/${t.id}/reject"><button type="submit">Reject</button></form>`
      : t.status === "approved"
        ? `<form method="post" action="/admin/translations/${t.id}/publish"><button type="submit">Publish</button></form> <form method="post" action="/admin/translations/${t.id}/reject"><button type="submit">Reject</button></form>`
        : "";
  const body = `<p>Subject: ${escapeHtml(t.subject_type)} &middot; Field: ${escapeHtml(t.field)} &middot; Language: ${escapeHtml(t.locale)} &middot; Store: ${escapeHtml(t.store_name)} &middot; Status: ${escapeHtml(t.status)}</p>
<p>AI job: ${escapeHtml(job?.id ?? "—")} (${escapeHtml(job?.status ?? "—")})</p>
<p><strong>Source:</strong> ${escapeHtml(t.source_text)}</p>
<p><strong>Translation:</strong> ${escapeHtml(t.translated_text)}</p>
<p>${actions}</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Translation", body }) };
}

async function transitionTranslationRoute(client, orgId, memberId, translationId, toStatus, traceId) {
  const moved = await transitionTranslation(client, orgId, translationId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This translation cannot move to that status.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "translation", entityId: translationId,
    action: `translation_${toStatus}`, details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/translations/${translationId}` };
}

async function competitorsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND c.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT c.id, c.name, c.website_url, c.status, s.name AS store_name
       FROM competitors c JOIN stores s ON s.id = c.store_id
      WHERE 1 = 1${where} ORDER BY c.name LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/competitors/new${storeId ? `?store=${storeId}` : ""}">New competitor</a></p>
${table(
  ["Competitor", "Website", "Store", "Status", ""],
  rows.map((c) => [
    escapeHtml(c.name),
    escapeHtml(c.website_url ?? "—"),
    escapeHtml(c.store_name),
    escapeHtml(c.status),
    `<a href="/admin/competitors/${c.id}">Open</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Competitors", body }) };
}

async function newCompetitorPage(client, orgId, url, error = null, values = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New competitor", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/competitors">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Name <input type="text" name="name" value="${escapeHtml(values.name ?? "")}" size="40"></label></p>
<p><label>Website <input type="text" name="website_url" value="${escapeHtml(values.website_url ?? "")}" size="40" placeholder="https://…"></label></p>
<p><button type="submit">Add competitor</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New competitor", body }) };
}

async function createCompetitorRoute(client, orgId, memberId, url, form, traceId) {
  const stores = await getStores(client);
  const storeId = form.get("store_id") ?? "";
  const name = (form.get("name") ?? "").trim();
  const websiteUrl = (form.get("website_url") ?? "").trim() || null;
  const values = { name, website_url: websiteUrl ?? "" };
  const store = stores.find((s) => s.id === storeId);
  if (!store) return newCompetitorPage(client, orgId, url, "Pick a store first.", values);
  if (!name) return newCompetitorPage(client, orgId, url, "Give the competitor a name.", values);
  let competitor;
  try {
    competitor = await addCompetitor(client, orgId, { storeId, name, websiteUrl });
  } catch (err) {
    return newCompetitorPage(client, orgId, url, err.message, values);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor", entityId: competitor.id,
    action: "competitor_added", details: { name }, traceId,
  });
  return { status: 303, redirect: `/admin/competitors/${competitor.id}` };
}

async function competitorDetailPage(client, orgId, competitorId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [c] } = await client.query(
    `SELECT c.*, s.name AS store_name FROM competitors c JOIN stores s ON s.id = c.store_id WHERE c.id = $1`,
    [competitorId],
  );
  if (!c) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor does not exist.</p>" }) };
  }
  const { rows: products } = await client.query(
    `SELECT cp.*, p.name AS our_name FROM competitor_products cp LEFT JOIN products p ON p.id = cp.product_id WHERE cp.competitor_id = $1 ORDER BY cp.name`,
    [competitorId],
  );
  const { rows: prices } = await client.query(
    `SELECT cp.price_minor, cp.currency, cp.observed_at, p.name AS product_name FROM competitor_prices cp LEFT JOIN products p ON p.id = cp.product_id WHERE cp.competitor_id = $1 ORDER BY cp.observed_at DESC LIMIT 20`,
    [competitorId],
  );
  const { rows: reports } = await client.query(
    `SELECT r.id, r.kind, r.status, r.updated_at, p.name AS product_name FROM competitor_reports r LEFT JOIN products p ON p.id = r.product_id WHERE r.competitor_id = $1 ORDER BY r.updated_at DESC LIMIT 20`,
    [competitorId],
  );
  const pauseForm = c.status === "active"
    ? `<form method="post" action="/admin/competitors/${c.id}/pause"><button type="submit">Pause tracking</button></form>`
    : `<form method="post" action="/admin/competitors/${c.id}/resume"><button type="submit">Resume tracking</button></form>`;
  const body = `<p>${escapeHtml(c.name)}${c.website_url ? ` — <a href="${escapeHtml(c.website_url)}">${escapeHtml(c.website_url)}</a>` : ""} &middot; Store: ${escapeHtml(c.store_name)} &middot; Status: ${escapeHtml(c.status)}</p>
<p>${pauseForm}</p>
<h2>Assortment (their products, as entered)</h2>
${table(
  ["Product", "Price", "Linked to our product", ""],
  products.map((p) => [
    escapeHtml(p.name),
    p.price_minor === null || p.price_minor === undefined ? "—" : escapeHtml(`${p.currency} ${(p.price_minor / 100).toFixed(2)}`),
    escapeHtml(p.our_name ?? "— not linked (gap) —"),
    p.product_id ? "" : `<form method="post" action="/admin/competitor-products/${p.id}/link"><input type="text" name="product_slug" size="20" placeholder="our product slug"><button type="submit">Link</button></form>`,
  ]),
)}
<form method="post" action="/admin/competitors/${c.id}/products">
<p><label>Name <input type="text" name="name" size="30"></label> <label>Price (minor) <input type="number" name="price_minor" min="0" size="10"></label> <label>Currency <input type="text" name="currency" value="INR" size="4"></label> <button type="submit">Add product</button></p>
</form>
<h2>Price observations</h2>
${table(
  ["Product", "Price", "Observed"],
  prices.map((p) => [
    escapeHtml(p.product_name ?? "—"),
    escapeHtml(`${p.currency} ${(p.price_minor / 100).toFixed(2)}`),
    escapeHtml(new Date(p.observed_at).toISOString().slice(0, 10)),
  ]),
)}
<form method="post" action="/admin/competitors/${c.id}/prices">
<p><label>Our product slug <input type="text" name="product_slug" size="20"></label> <label>Their price (minor) <input type="number" name="price_minor" min="0" size="10"></label> <label>Currency <input type="text" name="currency" value="INR" size="4"></label> <button type="submit">Record price</button></p>
</form>
<h2>Reports</h2>
${table(
  ["Kind", "Product", "Status", "Updated", ""],
  reports.map((r) => [
    escapeHtml(r.kind),
    escapeHtml(r.product_name ?? "—"),
    escapeHtml(r.status),
    escapeHtml(new Date(r.updated_at).toISOString().slice(0, 10)),
    `<a href="/admin/competitor-reports/${r.id}">Open</a>`,
  ]),
)}
<form method="post" action="/admin/competitors/${c.id}/reports">
<p><label>Kind <select name="kind"><option value="price_check">Price check</option><option value="assortment">Assortment</option><option value="gap">Gap analysis</option></select></label> <label>Product slug (price check only) <input type="text" name="product_slug" size="20"></label> <button type="submit">Draft report</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body }) };
}

async function addCompetitorProductRoute(client, orgId, memberId, competitorId, form, traceId) {
  const { rows: [c] } = await client.query("SELECT id, store_id FROM competitors WHERE id = $1", [competitorId]);
  if (!c) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor does not exist.</p>" }) };
  }
  const name = (form.get("name") ?? "").trim();
  const priceMinor = form.get("price_minor") === "" || form.get("price_minor") === null ? null : Number(form.get("price_minor"));
  const currency = (form.get("currency") ?? "INR").trim() || "INR";
  let row;
  try {
    row = await addCompetitorProduct(client, orgId, { storeId: c.store_id, competitorId, name, priceMinor, currency });
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor_product", entityId: row.id,
    action: "competitor_product_added", details: { competitor_id: competitorId, name }, traceId,
  });
  return { status: 303, redirect: `/admin/competitors/${competitorId}` };
}

async function linkCompetitorProductRoute(client, orgId, memberId, competitorProductId, form, traceId) {
  const { rows: [cp] } = await client.query("SELECT id, store_id, competitor_id FROM competitor_products WHERE id = $1", [competitorProductId]);
  if (!cp) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor product does not exist.</p>" }) };
  }
  const slug = (form.get("product_slug") ?? "").trim();
  const { rows: [product] } = await client.query("SELECT id FROM products WHERE slug = $1 AND store_id = $2", [slug, cp.store_id]);
  if (!product) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body: `<p><strong>Not saved:</strong> No product with that slug in this store.</p>` }) };
  }
  const linked = await linkCompetitorProduct(client, orgId, competitorProductId, product.id);
  if (!linked) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor product cannot be linked.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor_product", entityId: competitorProductId,
    action: "competitor_product_linked", details: { product_slug: slug }, traceId,
  });
  return { status: 303, redirect: `/admin/competitors/${cp.competitor_id}` };
}

async function recordCompetitorPriceRoute(client, orgId, memberId, competitorId, form, traceId) {
  const { rows: [c] } = await client.query("SELECT id, store_id FROM competitors WHERE id = $1", [competitorId]);
  if (!c) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor does not exist.</p>" }) };
  }
  const slug = (form.get("product_slug") ?? "").trim();
  const priceMinor = Number(form.get("price_minor"));
  const currency = (form.get("currency") ?? "INR").trim() || "INR";
  const { rows: [product] } = await client.query("SELECT id FROM products WHERE slug = $1 AND store_id = $2", [slug, c.store_id]);
  if (!product) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body: `<p><strong>Not saved:</strong> No product with that slug in this store.</p>` }) };
  }
  let row;
  try {
    row = await recordPrice(client, orgId, { storeId: c.store_id, competitorId, productId: product.id, priceMinor, currency });
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor_price", entityId: row.id,
    action: "competitor_price_recorded", details: { competitor_id: competitorId, product_slug: slug, price_minor: priceMinor }, traceId,
  });
  return { status: 303, redirect: `/admin/competitors/${competitorId}` };
}

async function draftCompetitorReportRoute(client, orgId, memberId, competitorId, form, traceId) {
  const { rows: [c] } = await client.query("SELECT id, store_id FROM competitors WHERE id = $1", [competitorId]);
  if (!c) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor does not exist.</p>" }) };
  }
  const kind = form.get("kind") ?? "";
  const slug = (form.get("product_slug") ?? "").trim();
  let productId = null;
  if (slug) {
    const { rows: [product] } = await client.query("SELECT id FROM products WHERE slug = $1 AND store_id = $2", [slug, c.store_id]);
    if (!product) {
      const orgName = await getOrgName(client, orgId);
      return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body: `<p><strong>Not saved:</strong> No product with that slug in this store.</p>` }) };
    }
    productId = product.id;
  }
  let report;
  try {
    ({ report } = await draftCompetitorReport(client, orgId, { storeId: c.store_id, competitorId, kind, productId }));
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Competitor", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor_report", entityId: report.id,
    action: "competitor_report_drafted", details: { competitor_id: competitorId, kind }, traceId,
  });
  return { status: 303, redirect: `/admin/competitor-reports/${report.id}` };
}

async function competitorReportDetailPage(client, orgId, reportId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [r] } = await client.query(
    `SELECT r.*, c.name AS competitor_name, p.name AS product_name FROM competitor_reports r
       JOIN competitors c ON c.id = r.competitor_id
       LEFT JOIN products p ON p.id = r.product_id
      WHERE r.id = $1`,
    [reportId],
  );
  if (!r) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This report does not exist.</p>" }) };
  }
  const { rows: [job] } = await client.query("SELECT id, status FROM ai_jobs WHERE id = $1", [r.ai_job_id]);
  const findings = Array.isArray(r.findings) ? r.findings : [];
  const actions =
    r.status === "draft"
      ? `<form method="post" action="/admin/competitor-reports/${r.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/competitor-reports/${r.id}/reject"><button type="submit">Reject</button></form>`
      : r.status === "approved"
        ? `<form method="post" action="/admin/competitor-reports/${r.id}/publish"><button type="submit">Publish</button></form> <form method="post" action="/admin/competitor-reports/${r.id}/reject"><button type="submit">Reject</button></form>`
        : "";
  const body = `<p>Competitor: ${escapeHtml(r.competitor_name)} &middot; Kind: ${escapeHtml(r.kind)} &middot; Product: ${escapeHtml(r.product_name ?? "—")} &middot; Status: ${escapeHtml(r.status)}</p>
<p>AI job: ${escapeHtml(job?.id ?? "—")} (${escapeHtml(job?.status ?? "—")})</p>
<p><strong>Summary:</strong> ${escapeHtml(r.summary)}</p>
${table(["Finding", "Value"], findings.map((f) => [escapeHtml(f.label), escapeHtml(f.value)]))}
<p>${actions}</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Competitor report", body }) };
}

async function transitionCompetitorReportRoute(client, orgId, memberId, reportId, toStatus, traceId) {
  const moved = await transitionCompetitorReport(client, orgId, reportId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This report cannot move to that status.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor_report", entityId: reportId,
    action: `competitor_report_${toStatus}`, details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/competitor-reports/${reportId}` };
}

async function competitorStatusRoute(client, orgId, memberId, competitorId, toStatus, traceId) {
  const moved = await setCompetitorStatus(client, orgId, competitorId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This competitor does not exist.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "competitor", entityId: competitorId,
    action: toStatus === "paused" ? "competitor_paused" : "competitor_resumed", details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/competitors/${competitorId}` };
}

async function voicePage(client, orgId, url, { error = null, note = null } = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND v.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT v.id, v.kind, v.subject_type, v.language, v.status, v.updated_at, s.name AS store_name
       FROM voice_assets v JOIN stores s ON s.id = v.store_id
      WHERE 1 = 1${where} ORDER BY v.updated_at DESC LIMIT 100`,
    args,
  );
  // --- Wave 0068 (Builder C): Voice AI (owner voice assistant loop).
  // Sessions and provider status live on this same page — the 0032
  // voice-assets list above is untouched. Provider rows are the
  // test provider only: it transcribes nothing and synthesises no
  // audio, and the page says so honestly — never a live provider.
  const { rows: configs } = await client.query(
    `SELECT kind, provider, status FROM voice_configs WHERE org_id = $1 ORDER BY kind`,
    [orgId],
  );
  const configByKind = new Map(configs.map((c) => [c.kind, c]));
  const providerLine = (kind) => {
    const row = configByKind.get(kind);
    return row
      ? `${escapeHtml(row.provider)} — ${escapeHtml(row.status)}`
      : "not connected";
  };
  const { rows: sessions } = await client.query(
    `SELECT id, language, status, created_at FROM voice_sessions
      WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [orgId],
  );
  const voiceAiSection = `
<h3>Voice AI — owner voice assistant</h3>
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>Speak, hear a suggestion, say haan or nahi — the plan executes only on your yes, through the same approval flow as the AI Business Manager. Providers below are test only, no real audio: the test provider transcribes nothing and synthesises no audio.</p>
<h3>Voice providers (test only, no real audio)</h3>
<p>Speech-to-text (STT): <strong>${providerLine("stt")}</strong> &middot; Text-to-speech (TTS): <strong>${providerLine("tts")}</strong></p>
<form method="post" action="/admin/voice/providers"><label>Kind <select name="kind"><option value="stt">Speech-to-text (STT)</option><option value="tts">Text-to-speech (TTS)</option></select></label> <input type="hidden" name="provider" value="test"> <button type="submit">Connect test provider</button></form>
<h3>Voice sessions (recent first)</h3>
${table(
  ["Session", "Language", "Status", "Created", ""],
  sessions.map((s) => [
    escapeHtml(s.id.slice(0, 8)),
    escapeHtml(s.language),
    escapeHtml(s.status),
    escapeHtml(new Date(s.created_at).toISOString().slice(0, 10)),
    `<a href="/admin/voice/sessions/${s.id}">Open</a>`,
  ]),
)}`;
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/voice/new${storeId ? `?store=${storeId}` : ""}">New voice asset</a></p>
${table(
  ["Kind", "Subject", "Language", "Store", "Status", "Updated", ""],
  rows.map((v) => [
    escapeHtml(v.kind === "tts" ? "Voice description" : "Voice note"),
    escapeHtml(v.subject_type),
    escapeHtml(`${SUPPORTED_LOCALES.find((l) => l.code === v.language)?.name ?? v.language} (${v.language})`),
    escapeHtml(v.store_name),
    escapeHtml(v.status),
    escapeHtml(new Date(v.updated_at).toISOString().slice(0, 10)),
    `<a href="/admin/voice/${v.id}">Open</a>`,
  ]),
)}
${voiceAiSection}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Voice", body }) };
}

async function newVoicePage(client, orgId, url, error = null, values = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New voice asset", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/voice">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Kind <select name="kind"><option value="tts">Voice description (reads the product aloud)</option><option value="voice_note">Voice note (your spoken note, transcribed)</option></select></label>
<label>Language <select name="language">${SUPPORTED_LOCALES.map((l) => `<option value="${l.code}"${l.code === "hi" ? " selected" : ""}>${escapeHtml(l.name)} (${l.code})</option>`).join("")}</select></label></p>
<p><label>Subject <select name="subject_type"><option value="product">Product</option><option value="page">Page</option><option value="post">Blog post</option></select></label>
<label>Slug <input type="text" name="subject_slug" value="${escapeHtml(values.subject_slug ?? "")}" size="30"></label></p>
<p><label>Text to speak (voice description only — blank reads the subject's own text) <input type="text" name="text" value="${escapeHtml(values.text ?? "")}" size="60"></label></p>
<p><label>Audio reference (voice note only) <input type="text" name="audio_ref" value="${escapeHtml(values.audio_ref ?? "")}" size="30" placeholder="note-001"></label></p>
<p>Test adapter returns the text that would be spoken and no audio — the flow (draft, approve, publish) is what is being tested. Real audio arrives when a TTS provider is connected.</p>
<p><button type="submit">Draft voice asset</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New voice asset", body }) };
}

const VOICE_TABLES = { product: "products", page: "pages", post: "posts" };

async function createVoiceRoute(client, orgId, memberId, url, form, traceId) {
  const stores = await getStores(client);
  const storeId = form.get("store_id") ?? "";
  const kind = form.get("kind") ?? "";
  const language = form.get("language") ?? "hi";
  const subjectType = form.get("subject_type") ?? "";
  const subjectSlug = (form.get("subject_slug") ?? "").trim();
  const text = (form.get("text") ?? "").trim() || null;
  const audioRef = (form.get("audio_ref") ?? "").trim();
  const values = { subject_slug: subjectSlug, text: text ?? "", audio_ref: audioRef };
  const store = stores.find((s) => s.id === storeId);
  if (!store) return newVoicePage(client, orgId, url, "Pick a store first.", values);
  const table = VOICE_TABLES[subjectType];
  if (!table) return newVoicePage(client, orgId, url, "Pick a subject type.", values);
  if (!subjectSlug) return newVoicePage(client, orgId, url, "Give the subject slug.", values);
  if (kind !== "tts" && kind !== "voice_note") return newVoicePage(client, orgId, url, "Pick a kind.", values);
  const { rows: [subject] } = await client.query(
    `SELECT id FROM ${table} WHERE slug = $1 AND store_id = $2`,
    [subjectSlug, storeId],
  );
  if (!subject) return newVoicePage(client, orgId, url, "No subject with that slug in this store.", values);
  let asset;
  try {
    if (kind === "tts") {
      ({ asset } = await draftVoiceDescription(client, orgId, { storeId, subjectType, subjectId: subject.id, language, text }));
    } else {
      if (!audioRef) return newVoicePage(client, orgId, url, "Give the audio reference to transcribe.", values);
      ({ asset } = await draftVoiceNote(client, orgId, { storeId, subjectType, subjectId: subject.id, language, audioRef }));
    }
  } catch (err) {
    return newVoicePage(client, orgId, url, err.message, values);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "voice_asset", entityId: asset.id,
    action: "voice_asset_drafted", details: { kind, subject_type: subjectType, language }, traceId,
  });
  return { status: 303, redirect: `/admin/voice/${asset.id}` };
}

async function voiceDetailPage(client, orgId, assetId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [v] } = await client.query(
    `SELECT v.*, s.name AS store_name FROM voice_assets v JOIN stores s ON s.id = v.store_id WHERE v.id = $1`,
    [assetId],
  );
  if (!v) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This voice asset does not exist.</p>" }) };
  }
  const { rows: [job] } = await client.query("SELECT id, status FROM ai_jobs WHERE id = $1", [v.ai_job_id]);
  const actions =
    v.status === "draft"
      ? `<form method="post" action="/admin/voice/${v.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/voice/${v.id}/reject"><button type="submit">Reject</button></form>`
      : v.status === "approved"
        ? `<form method="post" action="/admin/voice/${v.id}/publish"><button type="submit">Publish</button></form> <form method="post" action="/admin/voice/${v.id}/reject"><button type="submit">Reject</button></form>`
        : "";
  const body = `<p>Kind: ${escapeHtml(v.kind === "tts" ? "Voice description" : "Voice note")} &middot; Subject: ${escapeHtml(v.subject_type)} &middot; Language: ${escapeHtml(v.language)} &middot; Store: ${escapeHtml(v.store_name)} &middot; Status: ${escapeHtml(v.status)}</p>
<p>AI job: ${escapeHtml(job?.id ?? "—")} (${escapeHtml(job?.status ?? "—")})</p>
<p>Audio: ${escapeHtml(v.audio_url ?? "— no audio yet (test adapter returns text only) —")}</p>
<p><strong>Transcript:</strong> ${escapeHtml(v.transcript)}</p>
<p>${actions}</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Voice asset", body }) };
}

async function transitionVoiceRoute(client, orgId, memberId, assetId, toStatus, traceId) {
  const moved = await transitionVoiceAsset(client, orgId, assetId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This voice asset cannot move to that status.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "voice_asset", entityId: assetId,
    action: `voice_asset_${toStatus}`, details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/voice/${assetId}` };
}

// --- Wave 0068 (Builder C): Voice AI admin (owner voice assistant loop) ---
// Engine errors carry a machine code (.code) plus a human message:
// the page shows both, so a refusal names its reason.
function voiceErrorText(err) {
  return err?.code ? `${err.code}: ${err.message}` : err.message;
}

// GET /admin/voice/sessions/:id — the session's turns in order
// (transcript, or the transcript_reason when the turn has no
// transcript; intent; audio_status) plus the session's
// suggestions (speakable text + status) with approve / reject
// buttons while a suggestion is spoken. Unknown ids get the
// standard admin 404, exactly like the voice-asset detail page.
async function voiceAiSessionPage(client, orgId, sessionId, { error = null, note = null } = {}) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [session] } = await client.query(
    "SELECT id, language, status, created_at FROM voice_sessions WHERE id = $1 AND org_id = $2",
    [sessionId, orgId],
  );
  if (!session) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This voice session does not exist.</p>" }) };
  }
  const { rows: turns } = await client.query(
    `SELECT direction, transcript, transcript_reason AS "transcriptReason",
            audio_status AS "audioStatus", intent, created_at
       FROM voice_turns WHERE org_id = $1 AND session_id = $2
      ORDER BY created_at ASC, id ASC`,
    [orgId, session.id],
  );
  const { rows: suggestions } = await client.query(
    `SELECT id, speakable_text AS "speakableText", status, created_at
       FROM voice_suggestions WHERE org_id = $1 AND session_id = $2
      ORDER BY created_at DESC`,
    [orgId, session.id],
  );
  const turnLine = (t) => {
    const text = t.transcript ?? `no transcript — ${t.transcriptReason ?? "unknown reason"}`;
    return `<p><strong>${escapeHtml(t.direction)}:</strong> ${escapeHtml(text)} &middot; intent: ${escapeHtml(t.intent ?? "—")} &middot; audio: ${escapeHtml(t.audioStatus ?? "—")}</p>`;
  };
  const suggestionBlock = (s) => {
    const actions = s.status === "spoken"
      ? `<form method="post" action="/admin/voice/suggestions/${s.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/voice/suggestions/${s.id}/reject" style="display:inline"><button type="submit">Reject</button></form>`
      : "";
    return `<p><strong>${escapeHtml(s.speakableText)}</strong> — status: ${escapeHtml(s.status)} ${actions}</p>`;
  };
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p><a href="/admin/voice">Back to Voice</a></p>
<p>Language: ${escapeHtml(session.language)} &middot; Status: <strong>${escapeHtml(session.status)}</strong> &middot; Started: ${escapeHtml(new Date(session.created_at).toISOString().slice(0, 10))}</p>
<h3>Turns</h3>
${turns.length === 0 ? "<p>No turns yet.</p>" : turns.map(turnLine).join("")}
<h3>Suggestions</h3>
${suggestions.length === 0 ? "<p>No suggestions for this session yet.</p>" : suggestions.map(suggestionBlock).join("")}
<h3>Submit a transcript</h3>
<form method="post" action="/admin/voice/sessions/${session.id}/transcript"><label>Transcript <input name="transcript" size="60" required></label> <button type="submit">Send</button></form>
<p>Text input only — no audio is recorded here. A status question is answered from today's real paid orders; "suggestion batao" reads back the pending suggestion; "haan" / "nahi" decides it.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Voice session", body }) };
}

/** POST /admin/voice/providers — connect the test provider (kind stt/tts). RBAC: voice.manage. */
async function voiceAiConnectProviderRoute(client, orgId, { form, memberId, traceId, url }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "voice.manage");
  if (denied) return denied;
  try {
    const kind = (form.get("kind") ?? "").trim();
    const row = await connectVoiceProvider(client, orgId, { kind, provider: "test" });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "voice_config", entityId: row.id,
      action: "voice_provider_connected", details: { kind, provider: "test" }, traceId,
    });
    return { status: 303, redirect: "/admin/voice" };
  } catch (err) {
    return voicePage(client, orgId, url, { error: voiceErrorText(err) });
  }
}

/** POST /admin/voice/sessions/:id/transcript — submit a transcript, show the reply. RBAC: voice.manage. */
async function voiceAiTranscriptRoute(client, orgId, memberId, sessionId, { form, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "voice.manage");
  if (denied) return denied;
  const { rows: [session] } = await client.query(
    "SELECT id FROM voice_sessions WHERE id = $1 AND org_id = $2",
    [sessionId, orgId],
  );
  if (!session) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This voice session does not exist.</p>" }) };
  }
  try {
    const transcript = (form.get("transcript") ?? "").trim();
    const { intent, replyText } = await submitVoiceTranscript(client, orgId, { sessionId, transcript });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "voice_session", entityId: sessionId,
      action: "voice_transcript_submitted", details: { intent }, traceId,
    });
    void replyText;
    return { status: 303, redirect: `/admin/voice/sessions/${sessionId}` };
  } catch (err) {
    return voiceAiSessionPage(client, orgId, sessionId, { error: voiceErrorText(err) });
  }
}

/** POST /admin/voice/suggestions/:id/approve — voice yes through the existing approval flow. RBAC: voice.manage.
 * A money step refused (approval_required) or an observe_only
 * policy re-renders the session page with the NAMED error and
 * executes nothing; the suggestion stays spoken. */
async function voiceAiApproveSuggestionRoute(client, orgId, memberId, suggestionId, { traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "voice.manage");
  if (denied) return denied;
  const { rows: [suggestion] } = await client.query(
    "SELECT id, session_id AS \"sessionId\" FROM voice_suggestions WHERE id = $1 AND org_id = $2",
    [suggestionId, orgId],
  );
  if (!suggestion) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This voice suggestion does not exist.</p>" }) };
  }
  try {
    const result = await approveVoiceSuggestion(client, orgId, { suggestionId });
    if (!result.executed) {
      await writeAdminAudit(client, {
        orgId, memberId, entityType: "voice_suggestion", entityId: suggestionId,
        action: "voice_suggestion_approve_refused", details: { error: result.error }, traceId,
      });
      return voiceAiSessionPage(client, orgId, suggestion.sessionId, {
        error: `Approval refused: ${result.error} — nothing executed. The suggestion stays spoken.`,
      });
    }
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "voice_suggestion", entityId: suggestionId,
      action: "voice_suggestion_approved", details: { planId: result.planId }, traceId,
    });
    return { status: 303, redirect: `/admin/voice/sessions/${suggestion.sessionId}` };
  } catch (err) {
    return voiceAiSessionPage(client, orgId, suggestion.sessionId, { error: voiceErrorText(err) });
  }
}

/** POST /admin/voice/suggestions/:id/reject — voice no; runs nothing. RBAC: voice.manage. */
async function voiceAiRejectSuggestionRoute(client, orgId, memberId, suggestionId, { traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "voice.manage");
  if (denied) return denied;
  const { rows: [suggestion] } = await client.query(
    "SELECT id, session_id AS \"sessionId\" FROM voice_suggestions WHERE id = $1 AND org_id = $2",
    [suggestionId, orgId],
  );
  if (!suggestion) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This voice suggestion does not exist.</p>" }) };
  }
  try {
    await rejectVoiceSuggestion(client, orgId, { suggestionId });
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "voice_suggestion", entityId: suggestionId,
      action: "voice_suggestion_rejected", details: {}, traceId,
    });
    return { status: 303, redirect: `/admin/voice/sessions/${suggestion.sessionId}` };
  } catch (err) {
    return voiceAiSessionPage(client, orgId, suggestion.sessionId, { error: voiceErrorText(err) });
  }
}

async function adsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND c.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT c.id, c.platform, c.name, c.status, c.daily_budget_minor, c.currency, s.name AS store_name
       FROM ad_campaigns c JOIN stores s ON s.id = c.store_id
      WHERE 1 = 1${where} ORDER BY c.name LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/ads/new${storeId ? `?store=${storeId}` : ""}">New campaign</a></p>
<p class="muted">Recommendations are computed from the metrics you enter — nothing here spends, raises a budget, or launches anything. Live sync needs ad platform accounts, connected by Harshal.</p>
${table(
  ["Campaign", "Platform", "Store", "Daily budget", "Status", ""],
  rows.map((c) => [
    escapeHtml(c.name),
    escapeHtml(c.platform),
    escapeHtml(c.store_name),
    c.daily_budget_minor === null || c.daily_budget_minor === undefined ? "—" : escapeHtml(`${c.currency} ${(c.daily_budget_minor / 100).toFixed(2)}`),
    escapeHtml(c.status),
    `<a href="/admin/ads/${c.id}">Open</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads", body }) };
}

async function newCampaignPage(client, orgId, url, error = null, values = {}) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New campaign", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/ads">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Platform <select name="platform">${ADS_PROVIDERS.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}<option value="other">Other</option></select></label>
<label>Name <input type="text" name="name" value="${escapeHtml(values.name ?? "")}" size="40"></label></p>
<p><label>Daily budget (minor) <input type="number" name="daily_budget_minor" min="0" size="10"></label> <label>Currency <input type="text" name="currency" value="INR" size="4"></label></p>
<p><button type="submit">Add campaign</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New campaign", body }) };
}

async function createCampaignRoute(client, orgId, memberId, url, form, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  const stores = await getStores(client);
  const storeId = form.get("store_id") ?? "";
  const platform = form.get("platform") ?? "";
  const name = (form.get("name") ?? "").trim();
  const dailyBudgetMinor = form.get("daily_budget_minor") === "" || form.get("daily_budget_minor") === null ? null : Number(form.get("daily_budget_minor"));
  const currency = (form.get("currency") ?? "INR").trim() || "INR";
  const values = { name };
  const store = stores.find((s) => s.id === storeId);
  if (!store) return newCampaignPage(client, orgId, url, "Pick a store first.", values);
  if (!name) return newCampaignPage(client, orgId, url, "Give the campaign a name.", values);
  let campaign;
  try {
    campaign = await addCampaign(client, orgId, { storeId, platform, name, dailyBudgetMinor, currency });
  } catch (err) {
    return newCampaignPage(client, orgId, url, err.message, values);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "ad_campaign", entityId: campaign.id,
    action: "ad_campaign_added", details: { platform, name }, traceId,
  });
  return { status: 303, redirect: `/admin/ads/${campaign.id}` };
}

async function campaignDetailPage(client, orgId, campaignId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [c] } = await client.query(
    `SELECT c.*, s.name AS store_name FROM ad_campaigns c JOIN stores s ON s.id = c.store_id WHERE c.id = $1`,
    [campaignId],
  );
  if (!c) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This campaign does not exist.</p>" }) };
  }
  const { rows: metrics } = await client.query(
    "SELECT metric_date, spend_minor, impressions, clicks, conversions, revenue_minor, source FROM ad_metrics WHERE campaign_id = $1 ORDER BY metric_date DESC LIMIT 30",
    [campaignId],
  );
  const { rows: recommendations } = await client.query(
    `SELECT r.id, r.kind, r.title, r.status, r.updated_at, p.name AS product_name FROM ad_recommendations r
       LEFT JOIN products p ON p.id = r.product_id WHERE r.campaign_id = $1 ORDER BY r.updated_at DESC LIMIT 30`,
    [campaignId],
  );
  const statusForm = c.status === "active"
    ? `<form method="post" action="/admin/ads/${c.id}/pause"><button type="submit">Pause campaign</button></form>`
    : c.status === "paused"
      ? `<form method="post" action="/admin/ads/${c.id}/resume"><button type="submit">Resume campaign</button></form>`
      : "";
  const body = `<p>${escapeHtml(c.name)} &middot; ${escapeHtml(c.platform)} &middot; Store: ${escapeHtml(c.store_name)} &middot; Status: ${escapeHtml(c.status)} &middot; Daily budget: ${c.daily_budget_minor === null || c.daily_budget_minor === undefined ? "—" : escapeHtml(`${c.currency} ${(c.daily_budget_minor / 100).toFixed(2)}`)}</p>
<p>${statusForm}</p>
<h2>Metrics (entered by hand from the platform dashboard)</h2>
${table(
  ["Date", "Spend", "Impressions", "Clicks", "Conversions", "Revenue", "Source"],
  metrics.map((m) => [
    escapeHtml(new Date(m.metric_date).toISOString().slice(0, 10)),
    escapeHtml(`${c.currency} ${(m.spend_minor / 100).toFixed(2)}`),
    String(m.impressions),
    String(m.clicks),
    String(m.conversions),
    escapeHtml(`${c.currency} ${(m.revenue_minor / 100).toFixed(2)}`),
    escapeHtml(m.source),
  ]),
)}
<form method="post" action="/admin/ads/${c.id}/metrics">
<p><label>Date <input type="date" name="metric_date"></label> <label>Spend (minor) <input type="number" name="spend_minor" min="0" size="10"></label> <label>Impressions <input type="number" name="impressions" min="0" size="8"></label> <label>Clicks <input type="number" name="clicks" min="0" size="8"></label> <label>Conversions <input type="number" name="conversions" min="0" size="8"></label> <label>Revenue (minor) <input type="number" name="revenue_minor" min="0" size="10"></label> <button type="submit">Record metrics</button></p>
</form>
<h2>Recommendations</h2>
${table(
  ["Kind", "Title", "Product", "Status", "Updated", ""],
  recommendations.map((r) => [
    escapeHtml(r.kind),
    escapeHtml(r.title),
    escapeHtml(r.product_name ?? "—"),
    escapeHtml(r.status),
    escapeHtml(new Date(r.updated_at).toISOString().slice(0, 10)),
    `<a href="/admin/ad-recommendations/${r.id}">Open</a>`,
  ]),
)}
<form method="post" action="/admin/ads/${c.id}/recommendations">
<p><button type="submit">Generate recommendations from metrics</button></p>
</form>
<form method="post" action="/admin/ads/${c.id}/ad-copy">
<p><label>Product slug <input type="text" name="product_slug" size="20"></label> <button type="submit">Draft ad copy</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Campaign", body }) };
}

// --- Ads Hub (/admin/ads/hub, Wave 0059) ---
//
// Server-rendered hub over the ads-hub engine. Every write goes
// through an engine function (never a direct INSERT) and is audited.
// Only `test` is a live (full_api) provider — every other provider
// is registry-only or reporting-only, so its campaigns are created
// paused and its changes are made by hand on the platform. Feeds
// are generated files, not live platform syncs.

async function adsHubPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [counts] } = await client.query(
    `SELECT
       (SELECT count(*)::int FROM ads_hub_provider_configs WHERE org_id = $1) AS configs,
       (SELECT count(*)::int FROM ads_hub_feeds WHERE org_id = $1) AS feeds,
       (SELECT count(*)::int FROM ads_hub_optimizations WHERE org_id = $1 AND status = 'proposed') AS proposed,
       (SELECT count(*)::int FROM ads_hub_alerts WHERE org_id = $1 AND status = 'open') AS open_alerts`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Ads Hub</h1>
<p>One hub for advertising providers, product feeds, tracking, campaigns, performance, attribution, budget recommendations and monitoring. Only the <strong>test</strong> sandbox provider is a live (full_api) connection — every other provider is registry-only or reporting-only until a connector and credentials exist, so its campaigns are created paused and changes are made by hand on the platform. Feeds are generated files, not live platform syncs.</p>
${table(["Module", "What it does", "Open", ""], [
  ["Providers", "Connect providers (vault:// refs only) and discover the scopes the account actually granted", String(counts.configs), `<a href="/admin/ads/hub/providers">Open</a>`],
  ["Feeds", "Product feeds built from live variants, offers and inventory; rows without a price are named, never silently dropped", String(counts.feeds), `<a href="/admin/ads/hub/feeds">Open</a>`],
  ["Tracking", "Pixel / tag / server API / manual tracking config, verified from the owner's checklist", "—", `<a href="/admin/ads/hub/tracking">Open</a>`],
  ["Campaigns", "Hub campaign creation through the policy cap and the store budget gate", "—", `<a href="/admin/ads/hub/campaigns">Open</a>`],
  ["Performance", "Import performance by campaign name; per-campaign report from recorded metrics", "—", `<a href="/admin/ads/hub/performance">Open</a>`],
  ["Attribution", "First/last-touch attribution from recorded ad clicks to real orders", "—", `<a href="/admin/ads/hub/attribution">Open</a>`],
  ["Optimizations", "Budget recommendations are plans, never applied changes — applying one only records that you made the change by hand", String(counts.proposed), `<a href="/admin/ads/hub/optimizations">Open</a>`],
  ["Monitoring", "Spend vs cap, low ROAS, stale performance and disapproved creatives open deduped alerts", String(counts.open_alerts), `<a href="/admin/ads/hub/monitoring">Open</a>`],
])}
<p><a href="/admin/ads">Back to Ads</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub", body }) };
}

async function adsHubProvidersPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const { rows: configs } = await client.query(
    `SELECT c.*, s.name AS store_name FROM ads_hub_provider_configs c JOIN stores s ON s.id = c.store_id WHERE c.org_id = $1 ORDER BY c.provider, s.name`,
    [orgId],
  );
  const providers = listProviders();
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Providers</h1>
<p>Only <strong>test</strong> is a live (full_api) provider. Meta has a connector but no linked account, so it is reporting-only; every other provider is registry-only — the registry records availability, scopes and capabilities as documented, not as verified. Credentials are stored as <code>vault://</code> references only, never plaintext.</p>
${storeFilter(stores, storeId)}
<h2>Connect a provider</h2>
<form method="post" action="/admin/ads/hub/providers"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Provider <select name="provider">${providers.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Credential ref <input name="auth_ref" value="vault://ads/test" size="24"></label> <button type="submit">Connect</button></form>
<h2>Connections</h2>
${table(["Provider", "Store", "Integration", "Status", "Connected at", ""], configs.filter((c) => !storeId || c.store_id === storeId).map((c) => [
  escapeHtml(getProvider(c.provider)?.name ?? c.provider),
  escapeHtml(c.store_name),
  escapeHtml(c.integration_type),
  escapeHtml(c.status),
  c.connected_at ? escapeHtml(String(c.connected_at).slice(0, 19)) : "—",
  `<a href="/admin/ads/hub/providers/${c.id}">Open</a>${c.status !== "disconnected" ? ` <form method="post" action="/admin/ads/hub/providers/${c.id}/disconnect" style="display:inline"><button type="submit">Disconnect</button></form>` : ""}`,
]))}
<h2>Registry</h2>
${table(["Provider", "Category", "Integration", "Availability", "Auth", "Scopes"], providers.map((p) => [
  escapeHtml(p.name),
  escapeHtml(p.category),
  escapeHtml(p.integration),
  escapeHtml(p.availability.type === "global" ? "global" : `regions: ${p.availability.regions.join(", ")}`),
  escapeHtml(p.auth),
  escapeHtml(p.scopes.join(", ")),
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Providers", body }) };
}

async function adsHubProviderDetailPage(client, orgId, configId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [config] } = await client.query(
    `SELECT c.*, s.name AS store_name FROM ads_hub_provider_configs c JOIN stores s ON s.id = c.store_id WHERE c.id = $1 AND c.org_id = $2`,
    [configId, orgId],
  );
  if (!config) return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This provider connection does not exist.</p>" }) };
  const { rows: permissions } = await client.query(
    "SELECT scope, granted, discovered_at FROM ads_hub_permissions WHERE config_id = $1 ORDER BY scope",
    [configId],
  );
  const entry = getProvider(config.provider);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>${escapeHtml(entry?.name ?? config.provider)}</h1>
<p>Store: ${escapeHtml(config.store_name)} · Integration: ${escapeHtml(config.integration_type)} · Status: <strong>${escapeHtml(config.status)}</strong> · Auth ref: ${escapeHtml(config.auth_ref)} · Connected at: ${config.connected_at ? escapeHtml(String(config.connected_at).slice(0, 19)) : "—"}</p>
<p>${escapeHtml(entry?.notes ?? "")}</p>
<form method="post" action="/admin/ads/hub/providers/${config.id}/discover-permissions"><button type="submit">Discover permissions</button></form>
<h2>Permissions discovered</h2>
${table(["Scope", "Granted", "Discovered at"], permissions.map((p) => [
  escapeHtml(p.scope), p.granted ? "yes" : "no",
  p.discovered_at ? escapeHtml(String(p.discovered_at).slice(0, 19)) : "—",
]))}
<p>Required scopes: ${escapeHtml((entry?.scopes ?? []).join(", "))}</p>
<p><a href="/admin/ads/hub/providers">Back to Providers</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Provider", body }) };
}

async function adsHubFeedsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const { rows: feeds } = await client.query(
    `SELECT f.*, s.name AS store_name FROM ads_hub_feeds f JOIN stores s ON s.id = f.store_id WHERE f.org_id = $1 ORDER BY f.provider, s.name`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Feeds</h1>
<p>Feeds are generated files built from live products, variants, the primary supplier offer and inventory. Tracked variants are in stock only while available exceeds reserved; untracked variants carry availability <code>unknown</code>, never guessed. Rows without a usable price go to the invalid list by name — never silently dropped.</p>
${storeFilter(stores, storeId)}
<h2>Generate a feed</h2>
<form method="post" action="/admin/ads/hub/feeds"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Provider <select name="provider">${ADS_PROVIDERS.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <button type="submit">Generate feed</button></form>
${table(["Provider", "Store", "Format", "Status", "Rows", "Last generated", ""], feeds.filter((f) => !storeId || f.store_id === storeId).map((f) => [
  escapeHtml(getProvider(f.provider)?.name ?? f.provider),
  escapeHtml(f.store_name),
  escapeHtml(f.format),
  escapeHtml(f.status),
  String(f.row_count),
  f.last_generated_at ? escapeHtml(String(f.last_generated_at).slice(0, 19)) : "—",
  `<a href="/admin/ads/hub/feeds/${f.id}">Open</a>`,
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Feeds", body }) };
}

async function adsHubFeedDetailPage(client, orgId, feedId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [feed] } = await client.query(
    `SELECT f.*, s.name AS store_name FROM ads_hub_feeds f JOIN stores s ON s.id = f.store_id WHERE f.id = $1 AND f.org_id = $2`,
    [feedId, orgId],
  );
  if (!feed) return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This feed does not exist.</p>" }) };
  const { rows: generations } = await client.query(
    "SELECT * FROM ads_hub_feed_generations WHERE feed_id = $1 AND org_id = $2 ORDER BY created_at DESC LIMIT 20",
    [feedId, orgId],
  );
  const latest = generations[0];
  const invalidRows = latest?.invalid_rows ?? [];
  const sampleRows = latest?.rows ?? [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Feed — ${escapeHtml(getProvider(feed.provider)?.name ?? feed.provider)}</h1>
<p>Store: ${escapeHtml(feed.store_name)} · Format: ${escapeHtml(feed.format)} · Status: ${escapeHtml(feed.status)} · Rows: ${feed.row_count} · Last generated: ${feed.last_generated_at ? escapeHtml(String(feed.last_generated_at).slice(0, 19)) : "—"}</p>
<p>Feeds are generated files from the live catalog — not a live platform sync.</p>
<h2>Generations</h2>
${table(["Generated at", "Rows", "Invalid rows"], generations.map((g) => [
  escapeHtml(String(g.created_at).slice(0, 19)),
  String(g.row_count),
  String((g.invalid_rows ?? []).length),
]))}
<h2>Invalid rows (named, never silently dropped)</h2>
${table(["Product", "SKU", "Reason"], invalidRows.map((r) => [escapeHtml(r.name ?? "—"), escapeHtml(r.sku ?? "—"), escapeHtml(r.reason ?? "")]))}
<h2>Sample rows</h2>
<pre>${escapeHtml(JSON.stringify(sampleRows.slice(0, 5), null, 2))}</pre>
<p><a href="/admin/ads/hub/feeds">Back to Feeds</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Feed", body }) };
}

async function adsHubTrackingPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const { rows: rows } = await client.query(
    `SELECT t.*, s.name AS store_name FROM ads_hub_tracking t JOIN stores s ON s.id = t.store_id WHERE t.org_id = $1 ORDER BY t.provider, s.name`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Tracking</h1>
<p>Tracking is config plus a verification checklist recorded from the owner's confirmation — never claimed from a probe the hub cannot run.</p>
${storeFilter(stores, storeId)}
<h2>Configure tracking</h2>
<form method="post" action="/admin/ads/hub/tracking"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Provider <select name="provider">${ADS_PROVIDERS.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Type <select name="tracking_type"><option value="pixel">pixel</option><option value="tag">tag</option><option value="server_api">server_api</option><option value="manual">manual</option></select></label> <label>Identifier <input name="identifier" size="20"></label> <button type="submit">Save tracking</button></form>
${table(["Provider", "Store", "Type", "Status", "Verified at", ""], rows.filter((t) => !storeId || t.store_id === storeId).map((t) => [
  escapeHtml(getProvider(t.provider)?.name ?? t.provider),
  escapeHtml(t.store_name),
  escapeHtml(t.tracking_type),
  escapeHtml(t.status),
  t.verified_at ? escapeHtml(String(t.verified_at).slice(0, 19)) : "—",
  `<form method="post" action="/admin/ads/hub/tracking/${t.id}/verify" style="display:inline"><button type="submit">Verify</button></form>`,
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Tracking", body }) };
}

async function adsHubCampaignsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const { rows: campaigns } = await client.query(
    `SELECT c.*, s.name AS store_name FROM ad_campaigns c JOIN stores s ON s.id = c.store_id WHERE c.org_id = $1 ORDER BY c.name`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Campaigns</h1>
<p>Hub campaigns go through the AI policy cap and the store ads-budget gate. Campaigns for providers without a live connector are created <strong>paused</strong> — they spend nothing until the platform work is done by hand.</p>
${storeFilter(stores, storeId)}
<h2>Create a campaign</h2>
<form method="post" action="/admin/ads/hub/campaigns"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Provider <select name="provider">${ADS_PROVIDERS.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Name <input name="name" size="30" required></label> <label>Daily budget (minor) <input name="daily_budget_minor" type="number" min="0" value="5000"></label> <label>Currency <input name="currency" value="USD" size="4"></label> <button type="submit">Create campaign</button></form>
${table(["Campaign", "Platform", "Store", "Daily budget", "Status", ""], campaigns.filter((c) => !storeId || c.store_id === storeId).map((c) => [
  escapeHtml(c.name),
  escapeHtml(c.platform),
  escapeHtml(c.store_name),
  c.daily_budget_minor === null || c.daily_budget_minor === undefined ? "—" : escapeHtml(`${c.currency} ${(c.daily_budget_minor / 100).toFixed(2)}`),
  escapeHtml(c.status),
  `<a href="/admin/ads/${c.id}">Open</a>`,
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Campaigns", body }) };
}

async function adsHubPerformancePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const from = new Date(Date.now() - 30 * 86400e3).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 86400e3).toISOString().slice(0, 10);
  const report = await getCampaignReport(client, orgId, { from, to });
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Performance</h1>
<p>Performance is imported by campaign name — an unknown campaign name is refused with the name, never silently skipped. Imports are idempotent per campaign and date, and labelled <code>import</code>. Report window: ${escapeHtml(from)} to ${escapeHtml(to)}.</p>
${storeFilter(stores, storeId)}
<h2>Import performance</h2>
<form method="post" action="/admin/ads/hub/performance"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Provider <select name="provider">${ADS_PROVIDERS.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Campaign name <input name="campaign_name" size="24" required></label> <label>Date <input name="metric_date" type="date" value="${today}"></label> <label>Spend (minor) <input name="spend_minor" type="number" min="0" value="0" size="8"></label> <label>Impressions <input name="impressions" type="number" min="0" value="0" size="8"></label> <label>Clicks <input name="clicks" type="number" min="0" value="0" size="8"></label> <label>Conversions <input name="conversions" type="number" min="0" value="0" size="8"></label> <label>Revenue (minor) <input name="revenue_minor" type="number" min="0" value="0" size="8"></label> <button type="submit">Import performance</button></form>
<h2>Per-campaign report</h2>
${table(["Campaign", "Platform", "Status", "Spend", "Impressions", "Clicks", "Conversions", "Revenue", "ROAS"], report.campaigns.map((c) => [
  escapeHtml(c.name),
  escapeHtml(c.platform),
  escapeHtml(c.status),
  String(c.spendMinor),
  String(c.impressions),
  String(c.clicks),
  String(c.conversions),
  String(c.revenueMinor),
  c.roas === null ? "—" : c.roas.toFixed(2),
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Performance", body }) };
}

async function adsHubAttributionPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: clicks } = await client.query(
    "SELECT provider, campaign_id, clicked_at, session_token_hash FROM ads_hub_clicks WHERE org_id = $1 ORDER BY clicked_at DESC LIMIT 100",
    [orgId],
  );
  const { rows: attributions } = await client.query(
    `SELECT a.*, o.order_number FROM ads_hub_attributions a JOIN merchant_orders o ON o.id = a.order_id WHERE a.org_id = $1 ORDER BY a.created_at DESC LIMIT 100`,
    [orgId],
  );
  const { rows: orders } = await client.query(
    `SELECT o.id, o.order_number, s.name AS store_name FROM merchant_orders o JOIN stores s ON s.id = o.store_id WHERE s.org_id = $1 ORDER BY o.created_at DESC LIMIT 100`,
    [orgId],
  );
  const { rows: campaigns } = await client.query(
    "SELECT id, name FROM ad_campaigns WHERE org_id = $1 ORDER BY name",
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Attribution</h1>
<p>First/last-touch attribution from recorded ad clicks to real orders. Attributed revenue is the real order total; unknown margin stays unknown, never guessed. This is not platform-reported attribution.</p>
<h2>Attribute an order</h2>
${orders.length ? `<form method="post" action="/admin/ads/hub/attribution"><label>Order <select name="order_id">${orders.map((o) => `<option value="${o.id}">${escapeHtml(o.order_number)} (${escapeHtml(o.store_name)})</option>`).join("")}</select></label> <label>Session hash <input name="session_token_hash" size="64" required></label> <label>Model <select name="model"><option value="first_touch">first_touch</option><option value="last_touch">last_touch</option></select></label> <button type="submit">Attribute order</button></form>` : "<p>No orders yet — attribute once an order exists.</p>"}
<h2>Recorded clicks (first click wins per session)</h2>
${table(["Session", "Provider", "Campaign", "Clicked at"], clicks.map((c) => [
  escapeHtml(c.session_token_hash.slice(0, 12)),
  escapeHtml(c.provider),
  escapeHtml(campaigns.find((x) => x.id === c.campaign_id)?.name ?? "—"),
  escapeHtml(String(c.clicked_at).slice(0, 19)),
]))}
<h2>Attributions</h2>
${table(["Order", "Provider", "Model", "Weight (bps)", "Attributed revenue (minor)"], attributions.map((a) => [
  escapeHtml(a.order_number),
  escapeHtml(a.provider),
  escapeHtml(a.model),
  String(a.weight_bps),
  String(a.attributed_revenue_minor),
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Attribution", body }) };
}

async function adsHubOptimizationsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const { rows: recs } = await client.query(
    `SELECT o.*, c.name AS campaign_name FROM ads_hub_optimizations o LEFT JOIN ad_campaigns c ON c.id = o.campaign_id WHERE o.org_id = $1 ORDER BY o.created_at DESC LIMIT 100`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Optimizations</h1>
<p>A recommendation is a plan, never an applied change. Approving one does not move money. Applying one only records that you made the change <strong>by hand on the platform</strong> — this page never writes to any advertising platform.</p>
${storeFilter(stores, storeId)}
<h2>Generate recommendations</h2>
<form method="post" action="/admin/ads/hub/optimizations"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Generate budget recommendations</button></form>
${table(["Campaign", "Provider", "Action", "Amount (minor)", "Reason", "Status", ""], recs.filter((r) => !storeId || r.store_id === storeId).map((r) => [
  escapeHtml(r.campaign_name ?? "—"),
  escapeHtml(r.provider),
  escapeHtml(r.action),
  r.amount_minor === null ? "—" : String(r.amount_minor),
  escapeHtml(r.reason ?? ""),
  escapeHtml(r.status),
  r.status === "proposed"
    ? `<form method="post" action="/admin/ads/hub/optimizations/${r.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/ads/hub/optimizations/${r.id}/reject" style="display:inline"><button type="submit">Reject</button></form>`
    : r.status === "approved"
      ? `<form method="post" action="/admin/ads/hub/optimizations/${r.id}/apply" style="display:inline"><button type="submit">Mark applied (change made by hand)</button></form>`
      : "",
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Optimizations", body }) };
}

async function adsHubMonitoringPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const { rows: alerts } = await client.query(
    `SELECT a.*, c.name AS campaign_name FROM ads_hub_alerts a LEFT JOIN ad_campaigns c ON c.id = a.campaign_id WHERE a.org_id = $1 ORDER BY a.created_at DESC LIMIT 100`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Monitoring</h1>
<p>Spend vs cap, ROAS below 1, stale performance (no rows in 7 days) and disapproved creatives open deduped alerts — never a second open alert for the same store, campaign, provider and kind.</p>
${storeFilter(stores, storeId)}
<h2>Run monitoring checks</h2>
<form method="post" action="/admin/ads/hub/monitoring"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <button type="submit">Run monitoring now</button></form>
${table(["Campaign", "Provider", "Kind", "Severity", "Message", "Status", ""], alerts.filter((a) => !storeId || a.store_id === storeId).map((a) => [
  escapeHtml(a.campaign_name ?? "—"),
  escapeHtml(a.provider),
  escapeHtml(a.kind),
  escapeHtml(a.severity),
  escapeHtml(a.message),
  escapeHtml(a.status),
  a.status === "open"
    ? `<form method="post" action="/admin/ads/hub/alerts/${a.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/ads/hub/alerts/${a.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
    : a.status === "acknowledged"
      ? `<form method="post" action="/admin/ads/hub/alerts/${a.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
      : "",
]))}
<p><a href="/admin/ads/hub">Back to Ads Hub</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Ads Hub — Monitoring", body }) };
}

async function recordMetricsRoute(client, orgId, memberId, campaignId, form, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  const { rows: [c] } = await client.query("SELECT id, store_id FROM ad_campaigns WHERE id = $1", [campaignId]);
  if (!c) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This campaign does not exist.</p>" }) };
  }
  const metricDate = (form.get("metric_date") ?? "").trim();
  const num = (k) => (form.get(k) === "" || form.get(k) === null ? 0 : Number(form.get(k)));
  let row;
  try {
    row = await recordMetrics(client, orgId, {
      storeId: c.store_id, campaignId,
      metricDate, spendMinor: num("spend_minor"), impressions: num("impressions"),
      clicks: num("clicks"), conversions: num("conversions"), revenueMinor: num("revenue_minor"),
    });
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Campaign", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  if (!row) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This campaign does not exist.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "ad_metrics", entityId: row.id,
    action: "ad_metrics_recorded", details: { campaign_id: campaignId, metric_date: metricDate }, traceId,
  });
  return { status: 303, redirect: `/admin/ads/${campaignId}` };
}

async function generateRecommendationsRoute(client, orgId, memberId, campaignId, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  const { rows: [c] } = await client.query("SELECT id, store_id FROM ad_campaigns WHERE id = $1", [campaignId]);
  if (!c) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This campaign does not exist.</p>" }) };
  }
  let created;
  try {
    created = await generateRecommendations(client, orgId, { storeId: c.store_id, campaignId });
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Campaign", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  for (const rec of created) {
    await writeAdminAudit(client, {
      orgId, memberId, entityType: "ad_recommendation", entityId: rec.id,
      action: "ad_recommendation_generated", details: { campaign_id: campaignId, kind: rec.kind }, traceId,
    });
  }
  return { status: 303, redirect: `/admin/ads/${campaignId}` };
}

async function draftAdCopyRoute(client, orgId, memberId, campaignId, form, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  const { rows: [c] } = await client.query("SELECT id, store_id FROM ad_campaigns WHERE id = $1", [campaignId]);
  if (!c) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This campaign does not exist.</p>" }) };
  }
  const slug = (form.get("product_slug") ?? "").trim();
  const { rows: [product] } = await client.query("SELECT id FROM products WHERE slug = $1 AND store_id = $2", [slug, c.store_id]);
  if (!product) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Campaign", body: `<p><strong>Not saved:</strong> No product with that slug in this store.</p>` }) };
  }
  let recommendation;
  try {
    ({ recommendation } = await draftAdCopy(client, orgId, { storeId: c.store_id, campaignId, productId: product.id }));
  } catch (err) {
    const orgName = await getOrgName(client, orgId);
    return { status: 200, html: renderAdminPage({ orgName, title: "Campaign", body: `<p><strong>Not saved:</strong> ${escapeHtml(err.message)}</p>` }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "ad_recommendation", entityId: recommendation.id,
    action: "ad_copy_drafted", details: { campaign_id: campaignId, product_slug: slug }, traceId,
  });
  return { status: 303, redirect: `/admin/ad-recommendations/${recommendation.id}` };
}

async function recommendationDetailPage(client, orgId, recommendationId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [r] } = await client.query(
    `SELECT r.*, c.name AS campaign_name, p.name AS product_name FROM ad_recommendations r
       LEFT JOIN ad_campaigns c ON c.id = r.campaign_id
       LEFT JOIN products p ON p.id = r.product_id
      WHERE r.id = $1`,
    [recommendationId],
  );
  if (!r) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This recommendation does not exist.</p>" }) };
  }
  const { rows: [job] } = await client.query("SELECT id, status FROM ai_jobs WHERE id = $1", [r.ai_job_id]);
  const actions =
    r.status === "draft"
      ? `<form method="post" action="/admin/ad-recommendations/${r.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/ad-recommendations/${r.id}/reject"><button type="submit">Reject</button></form>`
      : r.status === "approved"
        ? `<form method="post" action="/admin/ad-recommendations/${r.id}/apply"><button type="submit">Mark applied</button></form> <form method="post" action="/admin/ad-recommendations/${r.id}/reject"><button type="submit">Reject</button></form>`
        : "";
  const body = `<p>Campaign: ${escapeHtml(r.campaign_name ?? "—")} &middot; Kind: ${escapeHtml(r.kind)} &middot; Product: ${escapeHtml(r.product_name ?? "—")} &middot; Status: ${escapeHtml(r.status)}</p>
<p>AI job: ${escapeHtml(job?.id ?? "—")} (${escapeHtml(job?.status ?? "—")})</p>
<p><strong>${escapeHtml(r.title)}</strong></p>
<p>${escapeHtml(r.rationale)}</p>
<p><strong>Suggested action:</strong> ${escapeHtml(r.suggested_action)}</p>
<p class="muted">Applying means doing it by hand on the ad platform — nothing here changes a campaign, a budget, or a spend.</p>
<p>${actions}</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Recommendation", body }) };
}

async function transitionRecommendationRoute(client, orgId, memberId, recommendationId, toStatus, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  const moved = await transitionRecommendation(client, orgId, recommendationId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This recommendation cannot move to that status.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "ad_recommendation", entityId: recommendationId,
    action: `ad_recommendation_${toStatus}`, details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/ad-recommendations/${recommendationId}` };
}

async function campaignStatusRoute(client, orgId, memberId, campaignId, toStatus, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  const moved = await setCampaignStatus(client, orgId, campaignId, toStatus);
  if (!moved) {
    const orgName = await getOrgName(client, orgId);
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This campaign does not exist.</p>" }) };
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "ad_campaign", entityId: campaignId,
    action: toStatus === "paused" ? "ad_campaign_paused" : "ad_campaign_resumed", details: {}, traceId,
  });
  return { status: 303, redirect: `/admin/ads/${campaignId}` };
}

async function paymentsPage(client, orgId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const stuck = await findStuckPayments(client, orgId);
  const section = (title, entries, actions) => {
    if (entries.length === 0) return `<h2>${title}</h2><p>None.</p>`;
    return `<h2>${title}</h2>${table(
      ["Order", "Payment", "Status", ""],
      entries.map((e) => [
        escapeHtml(e.orderNumber),
        escapeHtml(e.providerIntentId ?? "—"),
        escapeHtml(e.intentStatus ?? e.reason ?? ""),
        actions ? actions(e) : "",
      ]),
    )}`;
  };
  const recoverForm = (e, action, label) => `<form method="post" action="/admin/payments/recover"><input type="hidden" name="provider_intent_id" value="${escapeHtml(e.providerIntentId)}"><input type="hidden" name="action" value="${action}"><button type="submit">${label}</button></form>`;
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p><strong>Done:</strong> ${escapeHtml(note)}</p>` : ""}
<p class="muted">Stuck payments, found by the P3-06 recovery check. A mismatched capture is never auto-resolved — it needs a person. Nothing here confirms an order that is not truly paid.</p>
${section("Failed — buyer can retry with a new payment session", stuck.failed, (e) => "Ready to retry — the buyer starts a new payment session at checkout.")}
${section("Authorized-only — funds held, never captured", stuck.authorizedOnly, (e) => `${recoverForm(e, "capture", "Capture + confirm")} ${recoverForm(e, "release", "Release hold")}`)}
${section("Captured but unconfirmed — money taken, order still placed", stuck.capturedUnconfirmed, (e) => recoverForm(e, "confirm", "Re-confirm"))}
${section("Mismatched — captured amount does not match the order total", stuck.mismatched, (e) => `Over/under by ${e.currency} ${(e.deltaMinor / 100).toFixed(2)} — manual review only.`)}
<h2>Stale quotes — placed orders whose priced quote expired</h2>
${stuck.staleQuotes.length === 0 ? "<p>None.</p>" : table(
  ["Order", "Reason", ""],
  stuck.staleQuotes.map((e) => [
    escapeHtml(e.orderNumber),
    escapeHtml(e.reason),
    `<form method="post" action="/admin/payments/recover"><input type="hidden" name="order_id" value="${e.orderId}"><input type="hidden" name="action" value="cancel-stale-order"><button type="submit">Cancel stale order</button></form>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Payments", body }) };
}

async function recoverPaymentRoute(client, orgId, memberId, form, traceId) {
  const action = form.get("action") ?? "";
  const providerIntentId = (form.get("provider_intent_id") ?? "").trim() || null;
  const orderId = (form.get("order_id") ?? "").trim() || null;
  let provider = null;
  if (action === "capture" || action === "release") {
    const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
    if (typeof secret !== "string" || secret.length === 0) {
      return paymentsPage(client, orgId, "The payment provider is not configured (PSP_TEST_WEBHOOK_SECRET is not set) — capture and release need it.");
    }
    provider = createTestProvider({ webhookSecret: secret });
  }
  let result;
  try {
    result = await recoverPayment(client, orgId, provider, { providerIntentId, action, orderId });
  } catch (err) {
    return paymentsPage(client, orgId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "merchant_orders", entityId: result.orderId ?? result.order?.id ?? orderId,
    action: "payment_recovered", details: { recovery_action: action, provider_intent_id: providerIntentId }, traceId,
  });
  const note =
    result.recovered === "captured" || result.recovered === "confirmed"
      ? `Order ${result.order.orderNumber} is now paid.`
      : result.recovered === "released"
        ? "Hold released — the buyer can start a new payment session."
        : result.recovered === "stale-order-cancelled"
          ? `Stale order cancelled (${result.reason}) — the buyer re-places from the cart at fresh prices.`
          : "Retry is open — the buyer starts a new payment session at checkout.";
  return paymentsPage(client, orgId, null, note);
}

// Amounts typed by the owner are in major units ("71.46" = 7146 minor).
// Parsed as a string, never a float — 0.1 * 100 must never be 1000.
// Assumes a 2-decimal currency (USD / GBP / INR — the currencies the
// store sells in today).
function parseMajorToMinor(value) {
  const trimmed = String(value ?? "").trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "0").padEnd(2, "0"));
}

async function refundsPage(client, orgId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const { refunds, chargebacks } = await listRefunds(client, orgId);
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p><strong>Done:</strong> ${escapeHtml(note)}</p>` : ""}
<h2>New refund</h2>
<p class="muted">Refunds the captured payment, posts the ledger reversal, walks the order to refunded / partially_refunded, and tells the supplier side to stop fulfilment. The total refunded can never exceed the order total.</p>
<form method="post" action="/admin/refunds/issue">
  <label>Order number <input name="order_number" required></label>
  <label>Amount (e.g. 71.46) <input name="amount" required></label>
  <label>Reason <input name="reason" required></label>
  <button type="submit">Issue refund</button>
</form>
<h2>Refunds</h2>
${refunds.length === 0 ? "<p>None.</p>" : table(
  ["Order", "Amount", "Status", "Provider refund", "When"],
  refunds.map((r) => [
    escapeHtml(r.order_number),
    `${r.currency} ${(r.amount_minor / 100).toFixed(2)}`,
    escapeHtml(r.status),
    escapeHtml(r.provider_refund_id ?? "—"),
    escapeHtml(new Date(r.created_at).toISOString()),
  ]),
)}
<h2>Chargebacks</h2>
<p class="muted">Bank-initiated disputes. An opened chargeback never moves the order — only Won returns the money, Lost / Accepted keep it gone.</p>
${chargebacks.length === 0 ? "<p>None.</p>" : table(
  ["Order", "Amount", "Fee", "Status", "Reason", ""],
  chargebacks.map((cb) => [
    escapeHtml(cb.order_number),
    `${cb.currency} ${(cb.amount_minor / 100).toFixed(2)}`,
    `${cb.currency} ${(cb.fee_minor / 100).toFixed(2)}`,
    escapeHtml(cb.status),
    escapeHtml(cb.reason),
    cb.status === "opened"
      ? `<form method="post" action="/admin/chargebacks/${cb.id}/resolve"><input type="hidden" name="outcome" value="won"><button type="submit">Won</button></form> <form method="post" action="/admin/chargebacks/${cb.id}/resolve"><input type="hidden" name="outcome" value="lost"><button type="submit">Lost</button></form> <form method="post" action="/admin/chargebacks/${cb.id}/resolve"><input type="hidden" name="outcome" value="accepted"><button type="submit">Accept</button></form>`
      : "",
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Refunds", body }) };
}

async function issueRefundRoute(client, orgId, memberId, form, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "refunds.manage");
  if (denied) return denied;
  const orderNumber = (form.get("order_number") ?? "").trim();
  const amountMinor = parseMajorToMinor(form.get("amount"));
  const reason = (form.get("reason") ?? "").trim();
  if (!orderNumber || amountMinor === null || amountMinor <= 0 || !reason) {
    return refundsPage(client, orgId, "Order number, a positive amount (e.g. 71.46) and a reason are all required.");
  }
  const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    return refundsPage(client, orgId, "The payment provider is not configured (PSP_TEST_WEBHOOK_SECRET is not set) — refunds need it.");
  }
  const { rows: [order] } = await client.query(
    "SELECT id, order_number FROM merchant_orders WHERE order_number = $1",
    [orderNumber],
  );
  if (!order) return refundsPage(client, orgId, `no order '${orderNumber}' in this org`);
  const { rows: [intent] } = await client.query(
    "SELECT provider_intent_id FROM payment_intents WHERE order_id = $1 AND status IN ('captured', 'succeeded') ORDER BY updated_at DESC LIMIT 1",
    [order.id],
  );
  if (!intent) return refundsPage(client, orgId, `order ${orderNumber} has no captured payment to refund`);
  let result;
  try {
    result = await issueRefund(client, orgId, createTestProvider({ webhookSecret: secret }), {
      providerIntentId: intent.provider_intent_id, amountMinor, reason,
    });
  } catch (err) {
    return refundsPage(client, orgId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "merchant_orders", entityId: order.id,
    action: "order_refunded", details: { provider_refund_id: result.refund.providerRefundId, amount_minor: amountMinor, reason }, traceId,
  });
  return refundsPage(client, orgId, null, `Refunded ${result.refund.currency} ${(amountMinor / 100).toFixed(2)} on order ${orderNumber} — the order is now ${result.order.status}.`);
}

async function resolveChargebackRoute(client, orgId, memberId, chargebackId, form, traceId) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "refunds.manage");
  if (denied) return denied;
  const outcome = form.get("outcome") ?? "";
  if (!["won", "lost", "accepted"].includes(outcome)) {
    return refundsPage(client, orgId, "a chargeback resolves as won, lost or accepted");
  }
  let result;
  try {
    result = await resolveChargeback(client, orgId, { chargebackId, outcome });
  } catch (err) {
    return refundsPage(client, orgId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "merchant_orders", entityId: result.order.id,
    action: outcome === "won" ? "chargeback_won" : outcome === "lost" ? "chargeback_lost" : "chargeback_accepted",
    details: { chargeback_id: chargebackId }, traceId,
  });
  return refundsPage(client, orgId, null, `Chargeback resolved as ${outcome} — the order is now ${result.order.status}.`);
}

async function settlementsPage(client, orgId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const batches = await listSettlementBatches(client, orgId);
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p><strong>Done:</strong> ${escapeHtml(note)}</p>` : ""}
<p class="muted">A settlement batch is the PSP's report of what it paid out (captured - refunded - fees = payout). Import reconciles it against our own records in the same window. A variance can mean "timing" (money not yet settled) rather than "wrong" — resolve it with a note.</p>
<h2>Generate a test settlement</h2>
<p class="muted">Builds the batch the test PSP would report for a window, from our own records, and imports it. Test mode only.</p>
<form method="post" action="/admin/settlements/generate">
  <label>From <input type="datetime-local" name="from" required></label>
  <label>To <input type="datetime-local" name="to" required></label>
  <label>Currency <input name="currency" value="USD" required></label>
  <button type="submit">Generate + import</button>
</form>
<h2>Import a PSP report by hand</h2>
<form method="post" action="/admin/settlements/import">
  <label>Batch ID <input name="batch_id" required></label>
  <label>From <input type="datetime-local" name="range_start" required></label>
  <label>To <input type="datetime-local" name="range_end" required></label>
  <label>Currency <input name="currency" value="USD" required></label>
  <label>Captured <input name="captured" required></label>
  <label>Refunded <input name="refunded" required></label>
  <label>Fees <input name="fees" required></label>
  <label>Payout <input name="payout" required></label>
  <label>Settlement count <input name="settlement_count" required></label>
  <button type="submit">Import</button>
</form>
<h2>Batches</h2>
${batches.length === 0 ? "<p>None.</p>" : table(
  ["Batch", "Window", "Captured", "Refunded", "Fees", "Payout", "Status", ""],
  batches.map((b) => [
    escapeHtml(b.batch_id),
    `${escapeHtml(new Date(b.range_start).toISOString().slice(0, 10))} → ${escapeHtml(new Date(b.range_end).toISOString().slice(0, 10))}`,
    `${b.currency} ${(b.captured_minor / 100).toFixed(2)}${b.captured_delta_minor !== 0 ? ` (Δ ${(b.captured_delta_minor / 100).toFixed(2)})` : ""}`,
    `${b.currency} ${(b.refunded_minor / 100).toFixed(2)}${b.refunded_delta_minor !== 0 ? ` (Δ ${(b.refunded_delta_minor / 100).toFixed(2)})` : ""}`,
    `${b.currency} ${(b.fees_minor / 100).toFixed(2)}${b.fees_delta_minor !== 0 ? ` (Δ ${(b.fees_delta_minor / 100).toFixed(2)})` : ""}`,
    `${b.currency} ${(b.payout_minor / 100).toFixed(2)}${b.payout_delta_minor !== 0 ? ` (Δ ${(b.payout_delta_minor / 100).toFixed(2)})` : ""}`,
    escapeHtml(b.status),
    `<a href="/admin/settlements/${b.id}">Detail</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Settlements", body }) };
}

async function settlementDetailPage(client, orgId, batchId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const batches = await listSettlementBatches(client, orgId);
  const batch = batches.find((b) => b.id === batchId);
  if (!batch) return { status: 404, html: renderAdminPage({ orgName, title: "Settlement not found", body: "<p>No such settlement batch in this org.</p>" }) };
  const lines = await listSettlementLines(client, batchId);
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p><strong>Done:</strong> ${escapeHtml(note)}</p>` : ""}
<p><a href="/admin/settlements">← Settlements</a></p>
<h2>${escapeHtml(batch.batch_id)} — ${escapeHtml(batch.status)}</h2>
<p>Window ${escapeHtml(new Date(batch.range_start).toISOString())} → ${escapeHtml(new Date(batch.range_end).toISOString())}, ${escapeHtml(batch.currency)}.</p>
<p>Captured ${batch.currency} ${(batch.captured_minor / 100).toFixed(2)} (Δ ${(batch.captured_delta_minor / 100).toFixed(2)}) · Refunded ${(batch.refunded_minor / 100).toFixed(2)} (Δ ${(batch.refunded_delta_minor / 100).toFixed(2)}) · Fees ${(batch.fees_minor / 100).toFixed(2)} (Δ ${(batch.fees_delta_minor / 100).toFixed(2)}) · Payout ${(batch.payout_minor / 100).toFixed(2)} (Δ ${(batch.payout_delta_minor / 100).toFixed(2)}) · Count ${batch.settlement_count} (Δ ${batch.count_delta}).</p>
${batch.resolution_note ? `<p>Resolution: ${escapeHtml(batch.resolution_note)}</p>` : ""}
${batch.status === "variance" ? `<form method="post" action="/admin/settlements/${batch.id}/resolve"><label>Resolution note <input name="note" required></label><button type="submit">Resolve variance</button></form>` : ""}
${batch.status !== "resolved" ? `<form method="post" action="/admin/settlements/${batch.id}/reconcile"><button type="submit">Re-reconcile</button></form>` : ""}
<h2>Lines</h2>
${lines.length === 0 ? "<p>No lines — totals only.</p>" : table(
  ["Type", "Ref", "Amount", "Fee", "Status"],
  lines.map((l) => [
    escapeHtml(l.ref_type),
    escapeHtml(l.ref),
    `${batch.currency} ${(l.amount_minor / 100).toFixed(2)}`,
    `${batch.currency} ${(l.fee_minor / 100).toFixed(2)}`,
    escapeHtml(l.status),
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Settlement ${batch.batch_id}`, body }) };
}

async function generateSettlementRoute(client, orgId, memberId, form, traceId) {
  const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    return settlementsPage(client, orgId, "The payment provider is not configured (PSP_TEST_WEBHOOK_SECRET is not set) — generating a test settlement needs it.");
  }
  const from = new Date(form.get("from") ?? "");
  const to = new Date(form.get("to") ?? "");
  const currency = (form.get("currency") ?? "USD").trim().toUpperCase();
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) {
    return settlementsPage(client, orgId, "a valid from/to window is required (from before to)");
  }
  let result;
  try {
    const batch = await createTestProvider({ webhookSecret: secret }).simulateSettlementBatch(client, {
      from: from.toISOString(), to: to.toISOString(), currency,
    });
    result = await importSettlementBatch(client, orgId, batch);
  } catch (err) {
    return settlementsPage(client, orgId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "settlement_batches", entityId: result.batchId,
    action: "settlement_batch_imported", details: { status: result.status }, traceId,
  });
  return settlementsPage(client, orgId, null, `Settlement imported — ${result.status}${result.duplicate ? " (already imported, re-reconciled)" : ""}.`);
}

async function importSettlementRoute(client, orgId, memberId, form, traceId) {
  const batchId = (form.get("batch_id") ?? "").trim();
  const rangeStart = new Date(form.get("range_start") ?? "");
  const rangeEnd = new Date(form.get("range_end") ?? "");
  const currency = (form.get("currency") ?? "USD").trim().toUpperCase();
  const capturedMinor = parseMajorToMinor(form.get("captured"));
  const refundedMinor = parseMajorToMinor(form.get("refunded"));
  const feesMinor = parseMajorToMinor(form.get("fees"));
  const payoutMinor = parseMajorToMinor(form.get("payout"));
  const settlementCount = Number.parseInt(form.get("settlement_count") ?? "", 10);
  if (!batchId || Number.isNaN(rangeStart.getTime()) || Number.isNaN(rangeEnd.getTime()) ||
      capturedMinor === null || refundedMinor === null || feesMinor === null || payoutMinor === null ||
      !Number.isInteger(settlementCount) || settlementCount < 0) {
    return settlementsPage(client, orgId, "Batch ID, a valid window, amounts (e.g. 71.46) and a non-negative settlement count are all required.");
  }
  let result;
  try {
    result = await importSettlementBatch(client, orgId, {
      provider: "test", batchId, rangeStart: rangeStart.toISOString(), rangeEnd: rangeEnd.toISOString(),
      currency, capturedMinor, refundedMinor, feesMinor, payoutMinor, settlementCount,
    });
  } catch (err) {
    return settlementsPage(client, orgId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "settlement_batches", entityId: result.batchId,
    action: "settlement_batch_imported", details: { status: result.status }, traceId,
  });
  return settlementsPage(client, orgId, null, `Settlement ${batchId} imported — ${result.status}.`);
}

async function resolveSettlementRoute(client, orgId, memberId, batchId, form, traceId) {
  const note = (form.get("note") ?? "").trim();
  let result;
  try {
    result = await resolveSettlementVariance(client, orgId, { batchId, note });
  } catch (err) {
    return settlementDetailPage(client, orgId, batchId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "settlement_batches", entityId: batchId,
    action: "settlement_variance_resolved", details: { resolution_note: note }, traceId,
  });
  return settlementDetailPage(client, orgId, batchId, null, `Variance resolved — the batch is now ${result.status}.`);
}

async function reconcileSettlementRoute(client, orgId, memberId, batchId, traceId) {
  let result;
  try {
    result = await reconcileSettlementBatch(client, orgId, batchId);
  } catch (err) {
    return settlementDetailPage(client, orgId, batchId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "settlement_batches", entityId: batchId,
    action: "settlement_batch_reconciled", details: { status: result.status }, traceId,
  });
  return settlementDetailPage(client, orgId, batchId, null, `Re-reconciled — the batch is now ${result.status}.`);
}

async function suppliersPage(client, orgId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const suppliers = await listSuppliers(client, orgId);
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p><strong>Done:</strong> ${escapeHtml(note)}</p>` : ""}
<p class="muted">A supplier adapter is the boundary to a supplier (CJ, Doba, Printful, ... or the test supplier). Every adapter implements the same thirteen methods, and no method may be used until its capability is verified (sandbox or live) for that account, country and currency. A provider may support only a subset — partial support is normal, never a failure to hide. Live adapters need supplier accounts (BLOCKED_EXTERNAL); only the test adapter exists today.</p>
<h2>Register a supplier</h2>
<form method="post" action="/admin/suppliers/register">
  <label>Name <input name="name" required></label>
  <label>Adapter <select name="adapter"><option value="test">test</option><option value="cj">cj</option><option value="doba">doba</option><option value="printful">printful</option><option value="printify">printify</option><option value="bigbuy">bigbuy</option><option value="hypersku">hypersku</option><option value="eprolo">eprolo</option><option value="zendrop">zendrop</option><option value="custom_url">custom_url</option></select></label>
  <button type="submit">Register</button>
</form>
<h2>Suppliers</h2>
${suppliers.length === 0 ? "<p>None.</p>" : table(
  ["Name", "Adapter", "Status", ""],
  suppliers.map((sup) => [
    escapeHtml(sup.name),
    escapeHtml(sup.adapter),
    escapeHtml(sup.status),
    `<a href="/admin/suppliers/${sup.id}">Capabilities</a> · <a href="/admin/suppliers/${sup.id}/fallbacks">Fallbacks</a>`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Suppliers", body }) };
}

async function supplierDetailPage(client, orgId, supplierId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const suppliers = await listSuppliers(client, orgId);
  const supplier = suppliers.find((sup) => sup.id === supplierId);
  if (!supplier) return { status: 404, html: renderAdminPage({ orgName, title: "Supplier not found", body: "<p>No such supplier in this org.</p>" }) };
  const matrix = await listSupplierCapabilities(client, orgId, supplierId);
  const verified = matrix.filter((row) => row.status === "verified_sandbox" || row.status === "verified_live").length;
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p><strong>Done:</strong> ${escapeHtml(note)}</p>` : ""}
<p><a href="/admin/suppliers">← Suppliers</a></p>
<h2>${escapeHtml(supplier.name)} — ${escapeHtml(supplier.adapter)}</h2>
<p>${verified} of 13 capabilities verified.</p>
${supplier.adapter === "test" ? `<form method="post" action="/admin/suppliers/${supplier.id}/verify-test"><button type="submit">Run conformance + verify test adapter</button></form><p class="muted">Runs the thirteen-method conformance suite against the test adapter; when it passes, all thirteen capabilities are marked verified_sandbox.</p>` : `<p class="muted">Live verification needs a ${escapeHtml(supplier.adapter)} account (BLOCKED_EXTERNAL). Capabilities below are set by hand from the provider's own verification evidence.</p>`}
<h2>Capability matrix</h2>
${table(
  ["Capability", "Status", "Scope", "Proof", "Verified"],
  matrix.map((row) => [
    escapeHtml(row.capability),
    escapeHtml(row.status),
    escapeHtml(`${(row.scope?.countries ?? []).join(", ") || "—"} / ${(row.scope?.currencies ?? []).join(", ") || "—"}`),
    escapeHtml(row.proof ?? "—"),
    row.verified_at ? escapeHtml(new Date(row.verified_at).toISOString().slice(0, 10)) : "—",
  ]),
)}
<h2>Change a capability</h2>
<form method="post" action="/admin/suppliers/${supplier.id}/capabilities">
  <label>Capability <select name="capability">${matrix.map((row) => `<option value="${row.capability}">${row.capability}</option>`).join("")}</select></label>
  <label>Status <select name="to"><option value="verified_sandbox">verified_sandbox</option><option value="verified_live">verified_live</option><option value="unsupported">unsupported</option><option value="failed">failed</option><option value="unverified">unverified</option></select></label>
  <label>Countries (comma-separated, e.g. US,GB) <input name="countries"></label>
  <label>Currencies (comma-separated, e.g. USD,GBP) <input name="currencies"></label>
  <label>Proof (sandbox run id, docs URL, or owner note) <input name="proof"></label>
  <button type="submit">Save</button>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Supplier ${supplier.name}`, body }) };
}

async function registerSupplierRoute(client, orgId, memberId, form, traceId) {
  const name = (form.get("name") ?? "").trim();
  const adapter = (form.get("adapter") ?? "").trim();
  let supplier;
  try {
    supplier = await registerSupplier(client, orgId, { name, adapter });
  } catch (err) {
    return suppliersPage(client, orgId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "suppliers", entityId: supplier.id,
    action: "supplier_registered", details: { name: supplier.name, adapter: supplier.adapter }, traceId,
  });
  return suppliersPage(client, orgId, null, `Supplier ${supplier.name} registered — all thirteen capabilities start unverified.`);
}

function parseScopeList(value) {
  return (value ?? "").split(",").map((part) => part.trim().toUpperCase()).filter((part) => part.length > 0);
}

async function walkCapabilityRoute(client, orgId, memberId, supplierId, form, traceId) {
  const capability = (form.get("capability") ?? "").trim();
  const to = (form.get("to") ?? "").trim();
  const proof = (form.get("proof") ?? "").trim() || null;
  const countries = parseScopeList(form.get("countries"));
  const currencies = parseScopeList(form.get("currencies"));
  let result;
  try {
    result = await walkCapability(client, orgId, {
      supplierId, capability, to,
      scope: (countries.length > 0 || currencies.length > 0) ? { countries, currencies } : null,
      proof, actorRef: "owner",
    });
  } catch (err) {
    return supplierDetailPage(client, orgId, supplierId, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "supplier_capabilities", entityId: supplierId,
    action: "supplier_capability_changed", details: { capability, to: result.status }, traceId,
  });
  return supplierDetailPage(client, orgId, supplierId, null, result.unchanged ? `${capability} is already ${result.status}.` : `${capability} is now ${result.status}.`);
}

async function verifyTestRoute(client, orgId, memberId, supplierId, traceId) {
  const suppliers = await listSuppliers(client, orgId);
  const supplier = suppliers.find((sup) => sup.id === supplierId);
  if (!supplier) return suppliersPage(client, orgId, "No such supplier in this org.");
  if (supplier.adapter !== "test") {
    return supplierDetailPage(client, orgId, supplierId, "Only the test adapter can be verified this way — live adapters need a supplier account.");
  }
  let adapter;
  try {
    adapter = await createSupplierAdapter("test");
  } catch (err) {
    return supplierDetailPage(client, orgId, supplierId, err.message);
  }
  const checks = await runSupplierConformance(adapter);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    return supplierDetailPage(client, orgId, supplierId, `Conformance failed: ${failed.map((c) => c.check).join("; ")} — nothing was marked verified.`);
  }
  const matrix = await listSupplierCapabilities(client, orgId, supplierId);
  let marked = 0;
  for (const row of matrix) {
    if (row.status === "verified_live") continue;
    const result = await walkCapability(client, orgId, {
      supplierId, capability: row.capability, to: "verified_sandbox",
      proof: "conformance suite, all checks passed", actorRef: "owner",
    });
    if (!result.unchanged) marked += 1;
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "suppliers", entityId: supplierId,
    action: "supplier_test_verified", details: { checks_passed: checks.length, marked }, traceId,
  });
  return supplierDetailPage(client, orgId, supplierId, null, `Conformance passed (${checks.length} checks) — ${marked} capabilities marked verified_sandbox.`);
}

async function analyticsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");
  const currency = (url.searchParams.get("currency") ?? "USD").trim().toUpperCase();
  const to = toParam ? new Date(toParam) : new Date();
  const from = fromParam ? new Date(fromParam) : new Date(to.getTime() - 30 * 86400e3);
  let dashboard = null;
  if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
    try {
      dashboard = await getExecutiveDashboard(client, orgId, { from: from.toISOString(), to: to.toISOString(), currency });
    } catch (err) {
      error = err.message;
    }
  } else {
    error = "a valid from/to window is required (from before to)";
  }
  const fmt = (minor) => `${currency} ${(minor / 100).toFixed(2)}`;
  const pct = (ratio) => `${(ratio * 100).toFixed(1)}%`;
  const body = `
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">Every number below comes from a real record — captured intents, succeeded refunds, lost/accepted chargebacks, primary supplier offers, settlement lines. A margin with a missing input is shown as partial (unknown), never as zero. Rates are zero when their denominator is zero.</p>
<p><a href="/admin/analytics/funnel">Funnel &amp; reconciliation</a> · <a href="/admin/analytics/products">Product report</a> · <a href="/admin/analytics/finance">Finance report</a> · <a href="/admin/analytics/cohorts">Cohorts &amp; campaigns</a> · <a href="/admin/analytics/quality">Data quality</a> · <a href="/admin/analytics/custom">Custom reports &amp; exports</a> · <a href="/admin/analytics/ai">AI dashboard</a></p>
<form method="get" action="/admin/analytics">
  <label>From <input type="datetime-local" name="from" value="${escapeHtml(from.toISOString().slice(0, 16))}"></label>
  <label>To <input type="datetime-local" name="to" value="${escapeHtml(to.toISOString().slice(0, 16))}"></label>
  <label>Currency <input name="currency" value="${escapeHtml(currency)}"></label>
  <button type="submit">Show</button>
</form>
${dashboard ? `
<h2>${escapeHtml(dashboard.from.slice(0, 10))} → ${escapeHtml(dashboard.to.slice(0, 10))} · ${escapeHtml(dashboard.currency)}</h2>
<p>Revenue ${fmt(dashboard.revenueMinor)} · Orders paid ${dashboard.ordersPaid} · Average order value ${fmt(dashboard.averageOrderValueMinor)}</p>
<p>Refund rate ${pct(dashboard.refundRate)} · Chargeback rate ${pct(dashboard.chargebackRate)}</p>
<p>Realized margin ${fmt(dashboard.realizedMarginMinor)} (${pct(dashboard.marginRate)} of revenue) — ${dashboard.completeMargins} complete, ${dashboard.partialMargins} partial (unknown inputs, not zero)</p>
<p>Settlements: ${dashboard.settlementsMatched} matched · ${dashboard.settlementsVariance} variance</p>
<h2>Orders in this window</h2>
${dashboard.margins.length === 0 ? "<p>No paid orders in this window.</p>" : table(
  ["Order", "Status", "Revenue", "Margin", ""],
  dashboard.margins.map((m) => [
    escapeHtml(m.orderNumber),
    escapeHtml(m.status),
    m.revenueMinor === null ? "—" : fmt(m.revenueMinor),
    m.realizedMarginMinor === null ? `partial (${escapeHtml(m.missing.join("; "))})` : fmt(m.realizedMarginMinor),
    `<a href="/admin/analytics/orders/${m.orderId}">Detail</a>`,
  ]),
)}` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Analytics", body }) };
}

async function analyticsOrderPage(client, orgId, orderId, error = null) {
  const orgName = await getOrgName(client, orgId);
  let margin;
  try {
    margin = await computeOrderMargin(client, orgId, orderId);
  } catch (err) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Order margin not found", body: `<p>${escapeHtml(err.message)}</p>` }) };
  }
  const fmt = (minor) => minor === null ? "unknown" : `${margin.currency} ${(minor / 100).toFixed(2)}`;
  const body = `
<p><a href="/admin/analytics">← Analytics</a></p>
<h2>Order ${escapeHtml(margin.orderNumber)} — ${escapeHtml(margin.marginStatus)}</h2>
<p>Revenue ${fmt(margin.revenueMinor)} · Refunded ${fmt(margin.refundedMinor)} · Chargebacks ${fmt(margin.chargebackMinor)}</p>
<p>Supplier cost ${fmt(margin.supplierCostMinor)} · Freight ${fmt(margin.freightMinor)} · Tax ${fmt(margin.taxMinor)} · PSP fees ${fmt(margin.pspFeesMinor)}</p>
<p><strong>Realized margin: ${fmt(margin.realizedMarginMinor)}</strong></p>
${margin.missing.length > 0 ? `<p class="muted">Missing inputs (why this margin is partial): ${escapeHtml(margin.missing.join("; "))}</p>` : "<p>Every input comes from a real record.</p>"}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Margin ${margin.orderNumber}`, body }) };
}

// P5-07/08/09/12 report pages. Each page takes the same window
// form as the executive dashboard; a value with no record is
// shown as unknown, never as zero.
function reportWindow(url) {
  const to = url.searchParams.get("to") ? new Date(url.searchParams.get("to")) : new Date();
  const from = url.searchParams.get("from") ? new Date(url.searchParams.get("from")) : new Date(to.getTime() - 30 * 86400e3);
  const currency = (url.searchParams.get("currency") ?? "USD").trim().toUpperCase();
  return { from, to, currency };
}

function windowForm(action, { from, to, currency }) {
  return `<form method="get" action="${action}">
  <label>From <input type="datetime-local" name="from" value="${escapeHtml(from.toISOString().slice(0, 16))}"></label>
  <label>To <input type="datetime-local" name="to" value="${escapeHtml(to.toISOString().slice(0, 16))}"></label>
  <label>Currency <input name="currency" value="${escapeHtml(currency)}"></label>
  <button type="submit">Show</button>
</form>`;
}

async function analyticsFunnelPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { from, to } = reportWindow(url);
  let funnel = null;
  let recon = null;
  if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
    try {
      funnel = await getFunnel(client, orgId, { from: from.toISOString(), to: to.toISOString() });
      recon = await reconcileFunnel(client, orgId, { from: from.toISOString(), to: to.toISOString() });
    } catch (err) {
      error = err.message;
    }
  } else {
    error = "a valid from/to window is required (from before to)";
  }
  const fmtCount = (n) => n === null ? "unknown" : String(n);
  const fmtConv = (r) => r === null ? "—" : `${(r * 100).toFixed(1)}%`;
  const body = `
<p><a href="/admin/analytics">← Analytics</a></p>
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">The funnel counts distinct carts, checkouts and orders from recorded facts. Product views are consent-gated buyer behaviour and are not recorded — that step is unknown, never zero.</p>
${windowForm("/admin/analytics/funnel", { from, to, currency: "USD" })}
${funnel ? `
<h2>Funnel ${escapeHtml(funnel.from.slice(0, 10))} → ${escapeHtml(funnel.to.slice(0, 10))}</h2>
${table(["Step", "Count", "Conversion from previous", "Note"], funnel.steps.map((s) => [
  escapeHtml(s.label), fmtCount(s.count), fmtConv(s.conversionFromPrevious), s.note ? escapeHtml(s.note) : "",
]))}
<h2>Reconciliation — events vs source records</h2>
<p>${recon.mismatches === 0 ? "Every step reconciles." : `${recon.mismatches} step(s) do not reconcile — a recording gap, not a guess.`}</p>
${table(["Step", "Events", "Records", "Status", "Records without an event"], recon.checks.map((c) => [
  escapeHtml(c.label), String(c.events), String(c.records), escapeHtml(c.status),
  c.missingEventIds.length === 0 ? "" : escapeHtml(c.missingEventIds.join(", ")),
]))}` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Funnel", body }) };
}

async function analyticsProductsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { from, to, currency } = reportWindow(url);
  let report = null;
  if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
    try {
      report = await getProductReport(client, orgId, { from: from.toISOString(), to: to.toISOString(), currency });
    } catch (err) {
      error = err.message;
    }
  } else {
    error = "a valid from/to window is required (from before to)";
  }
  const fmt = (minor) => `${currency} ${(minor / 100).toFixed(2)}`;
  const body = `
<p><a href="/admin/analytics">← Analytics</a></p>
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">Per-variant units and revenue from the lines of paid orders. The contribution is line revenue less the primary supplier offer — freight, tax and PSP fees live at order level, so they are not allocated to a variant. A variant with no primary offer (or one in another currency) is unknown, never zero.</p>
${windowForm("/admin/analytics/products", { from, to, currency })}
${report ? `
<h2>Products ${escapeHtml(report.from.slice(0, 10))} → ${escapeHtml(report.to.slice(0, 10))} · ${escapeHtml(report.currency)}</h2>
${report.variants.length === 0 ? "<p>No paid orders in this window.</p>" : table(
  ["Product", "Variant", "Supplier", "Units", "Orders", "Revenue", "Contribution"],
  report.variants.map((v) => [
    escapeHtml(v.productName), escapeHtml(v.sku), escapeHtml(v.supplierName ?? "—"),
    String(v.units), String(v.orders), fmt(v.revenueMinor),
    v.contributionMinor === null ? `unknown (${escapeHtml(v.contributionUnknownReason)})` : fmt(v.contributionMinor),
  ]),
)}
<h2>Fulfillment</h2>
<p>Orders without any fulfillment: ${report.fulfillment.ordersWithoutFulfillment}</p>
${report.fulfillment.byStatus.length === 0 ? "" : table(
  ["Status", "Fulfillments"],
  report.fulfillment.byStatus.map((f) => [escapeHtml(f.status), String(f.n)]),
)}` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Product report", body }) };
}

async function analyticsFinancePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { from, to, currency } = reportWindow(url);
  let report = null;
  if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
    try {
      report = await getFinanceReport(client, orgId, { from: from.toISOString(), to: to.toISOString(), currency });
    } catch (err) {
      error = err.message;
    }
  } else {
    error = "a valid from/to window is required (from before to)";
  }
  const fmt = (minor) => `${currency} ${(minor / 100).toFixed(2)}`;
  const body = `
<p><a href="/admin/analytics">← Analytics</a></p>
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">Money by PSP, refunds and chargebacks from the PSP's own records, settlements from the imported batches, and profit from the realized margins — complete rows only; partial rows are counted, not hidden.</p>
${windowForm("/admin/analytics/finance", { from, to, currency })}
${report ? `
<h2>Finance ${escapeHtml(report.from.slice(0, 10))} → ${escapeHtml(report.to.slice(0, 10))} · ${escapeHtml(report.currency)}</h2>
<p>Refunded ${fmt(report.refundedMinor)} (${report.refundCount} refunds) · Lost/accepted chargebacks ${fmt(report.chargebackAmountMinor)} + ${fmt(report.chargebackFeesMinor)} fees (${report.chargebackCount})</p>
<p><strong>Realized margin ${fmt(report.realizedMarginMinor)}</strong> — ${report.completeMargins} complete, ${report.partialMargins} partial</p>
${report.providers.length === 0 ? "<p>No captured payments in this window.</p>" : table(
  ["Provider", "Captured", "Payments"],
  report.providers.map((p) => [escapeHtml(p.provider), fmt(p.capturedMinor), String(p.capturedCount)]),
)}
<h2>Settlements</h2>
${report.settlements.length === 0 ? "<p>No settlement batches in this window.</p>" : table(
  ["Batch", "Provider", "Status", "Expected payout", "Payout difference"],
  report.settlements.map((b) => [
    escapeHtml(b.batchId), escapeHtml(b.provider), escapeHtml(b.status),
    fmt(b.expectedPayoutMinor), b.payoutDeltaMinor === 0 ? "0" : fmt(b.payoutDeltaMinor),
  ]),
)}` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Finance report", body }) };
}

async function analyticsCohortsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { from, to, currency } = reportWindow(url);
  let cohorts = null;
  let campaigns = null;
  if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from < to) {
    try {
      cohorts = await getCohorts(client, orgId, { currency });
      campaigns = await getCampaignReport(client, orgId, { from: from.toISOString(), to: to.toISOString() });
    } catch (err) {
      error = err.message;
    }
  } else {
    error = "a valid from/to window is required (from before to)";
  }
  const fmt = (minor) => `${currency} ${(minor / 100).toFixed(2)}`;
  const body = `
<p><a href="/admin/analytics">← Analytics</a></p>
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">Cohorts group customers by their first-order month. Campaigns come from ad metrics; SEO has no source connected and is not shown rather than invented.</p>
${windowForm("/admin/analytics/cohorts", { from, to, currency })}
${cohorts ? `
<h2>Cohorts</h2>
${cohorts.length === 0 ? "<p>No paid orders yet.</p>" : table(
  ["Cohort", "Customers", "Repeat customers", "Repeat rate", "Orders", "Revenue"],
  cohorts.map((c) => [
    escapeHtml(c.cohort), String(c.customers), String(c.repeatCustomers),
    `${(c.repeatRate * 100).toFixed(1)}%`, String(c.orders), fmt(c.revenueMinor),
  ]),
)}
<h2>Campaigns</h2>
${campaigns.campaigns.length === 0 ? "<p>No campaigns yet.</p>" : table(
  ["Campaign", "Platform", "Status", "Spend", "Impressions", "Clicks", "CTR", "ROAS"],
  campaigns.campaigns.map((c) => [
    escapeHtml(c.name), escapeHtml(c.platform), escapeHtml(c.status), fmt(c.spendMinor),
    String(c.impressions), String(c.clicks),
    c.ctr === null ? "unknown (no impressions)" : `${(c.ctr * 100).toFixed(2)}%`,
    c.roas === null ? "unknown (no spend)" : `${c.roas.toFixed(2)}x`,
  ]),
)}
<p><strong>SEO:</strong> ${escapeHtml(campaigns.seo.note)}</p>` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Cohorts & campaigns", body }) };
}

async function analyticsQualityPage(client, orgId, url, error = null, notice = null) {
  const orgName = await getOrgName(client, orgId);
  let quality = null;
  try {
    quality = await getDataQuality(client, orgId);
  } catch (err) {
    error = err.message;
  }
  const body = `
<p><a href="/admin/analytics">← Analytics</a></p>
${notice ? `<p><strong>${escapeHtml(notice)}</strong></p>` : ""}
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">Data-quality monitors run the same rules the analytics foundation set: unknown is never zero, late facts are flagged, open variances breach, and every recorded event must have its source record behind it. A breach opens one alert (deduped while it stays open).</p>
<form method="post" action="/admin/analytics/quality/run">
  <button type="submit">Run checks &amp; open alerts for breaches</button>
</form>
${quality ? `
<p>Checked at ${escapeHtml(quality.checkedAt)} — ${quality.breaches} breach(es)</p>
${table(["Check", "Status", "Count", "Detail"], quality.checks.map((c) => [
  escapeHtml(c.check), escapeHtml(c.status), String(c.count), escapeHtml(c.detail),
]))}` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Data quality", body }) };
}

async function runQualityChecksRoute(client, orgId, memberId, traceId) {
  let result;
  try {
    result = await fireQualityAlerts(client, orgId);
  } catch (err) {
    return analyticsQualityPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
  await writeAdminAudit(client, {
    orgId, memberId, entityType: "ai_alerts", entityId: null,
    action: "data_quality_checks_run", details: { alerts_opened: result.opened.length }, traceId,
  });
  return analyticsQualityPage(client, orgId, { searchParams: new URLSearchParams() }, null,
    result.opened.length === 0 ? "Checks ran — no breach, no alert opened." : `Checks ran — ${result.opened.length} alert(s) opened: ${result.opened.map((a) => a.trigger).join(", ")}.`);
}

// P5-10 custom reports + P5-11 AI dashboard admin pages.

async function analyticsCustomPage(client, orgId, url, error) {
  const orgName = await getOrgName(client, orgId);
  const reports = await listCustomReports(client, orgId);
  const rows = reports.map((r) => [
    `<a href="/admin/analytics/custom/${r.id}">${escapeHtml(r.name)}</a>`,
    escapeHtml(r.kind),
    `<code>${escapeHtml((r.config?.columns ?? []).join(", ") || "all columns")}</code>`,
    new Date(r.created_at).toLocaleString(),
  ]);
  const body = `<p><a href="/admin/analytics">← Analytics</a></p>
<h1>Custom reports</h1>
<p>A saved report is a definition — a base report plus a column selection. The export re-runs the report live every time, so a saved report can never go stale, and it can only ever show this org's rows.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${table(["Name", "Base report", "Columns", "Saved"], rows)}
<h2>Save a new report</h2>
<form method="post" action="/admin/analytics/custom">
<label>Name <input name="name" required maxlength="100"></label>
<label>Base report <select name="kind">
<option value="funnel">Funnel</option><option value="products">Products</option>
<option value="finance">Finance</option><option value="cohorts">Cohorts</option>
<option value="quality">Data quality</option><option value="ai">AI dashboard</option>
</select></label>
<label>Columns (comma-separated, blank = all) <input name="columns"></label>
<button type="submit">Save report</button>
</form>
<p><a href="/admin/analytics">Back to analytics</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Custom reports", body }) };
}

async function analyticsCustomDetailPage(client, orgId, url, reportId, error) {
  const orgName = await getOrgName(client, orgId);
  let report;
  try {
    report = await getCustomReport(client, orgId, reportId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This custom report does not exist in your org.</p>" }) };
  }
  const q = reportWindow(url);
  const base = `kind=${report.kind}&custom=${report.id}${q.from ? `&from=${encodeURIComponent(q.from)}` : ""}${q.to ? `&to=${encodeURIComponent(q.to)}` : ""}&currency=${encodeURIComponent(q.currency)}`;
  const body = `<p><a href="/admin/analytics">← Analytics</a></p>
<h1>${escapeHtml(report.name)}</h1>
<p>Base report: <strong>${escapeHtml(report.kind)}</strong> · Columns: <code>${escapeHtml((report.config?.columns ?? []).join(", ") || "all columns")}</code></p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h2>Download</h2>
<p>Every download is this org's data only, and carries a manifest (kind, window, columns, row count, SHA-256) so the file can be checked, not trusted.</p>
<ul>
<li><a href="/admin/analytics/export?${base}&format=csv">CSV</a></li>
<li><a href="/admin/analytics/export?${base}&format=json">JSON</a></li>
<li><a href="/admin/analytics/export?${base}&format=xlsx">Excel (.xlsx)</a></li>
<li><a href="/admin/analytics/export?${base}&format=pdf">PDF</a></li>
</ul>
${windowForm(`/admin/analytics/custom/${report.id}`, q)}
<form method="post" action="/admin/analytics/custom/${report.id}/delete">
<button type="submit">Delete this saved report</button>
</form>
<p><a href="/admin/analytics/custom">Back to custom reports</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: report.name, body }) };
}

async function analyticsAiPage(client, orgId, url, error) {
  const orgName = await getOrgName(client, orgId);
  const q = reportWindow(url);
  const dashboard = await getAiDashboard(client, orgId, { from: q.from, to: q.to });
  const fmt = (minor) => `${q.currency} ${(minor / 100).toFixed(2)}`;
  const body = `<p><a href="/admin/analytics">← Analytics</a></p>
<h1>AI dashboard</h1>
<p>What the AI staff did, what it cost, and what it expected versus what happened. A cost with no record is unknown, never zero — and no token price is invented.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h2>Cost</h2>
<p>Known cost in this window: <strong>${fmt(dashboard.cost.knownCostMinor)}</strong>${dashboard.cost.unknownCostJobs > 0 ? ` — ${dashboard.cost.unknownCostJobs} job(s) have no recorded cost.` : ""}</p>
${table(["Kind", "Jobs", "With a cost", "Without a cost", "Total cost"], dashboard.cost.byKind.map((c) => [c.kind, c.jobs, c.jobsWithCost, c.jobsWithoutCost, fmt(c.totalCostMinor)]))}
${table(["Provider", "Jobs", "With a cost", "Without a cost", "Total cost"], dashboard.cost.byProvider.map((c) => [c.provider, c.jobs, c.jobsWithCost, c.jobsWithoutCost, fmt(c.totalCostMinor)]))}
<p>${escapeHtml(dashboard.cost.note)}</p>
<h2>Executions</h2>
<p>${dashboard.executions.total} step execution(s), ${dashboard.executions.attempts} attempt(s), ${dashboard.executions.failed} failed or dead.</p>
${table(["Step", "State", "Count", "Attempts"], dashboard.executions.byStep.map((e) => [e.stepKind, e.state, e.count, e.attempts]))}
<h2>Plans &amp; opportunities</h2>
${table(["Plans by status", "Count"], dashboard.plans.byStatus.map((p) => [p.status, p.count]))}
${table(["Opportunities by status", "Count"], dashboard.opportunities.byStatus.map((o) => [o.status, o.count]))}
<h2>Forecast vs actual</h2>
<p>Only opportunities that carry an expected value are listed. The actual is unknown — no realized-value link exists yet; the Experimentation Lab (v2) will tie an opportunity to its realized margin.</p>
${table(["Opportunity", "Status", "Forecast", "Actual"], dashboard.forecastsVsActual.map((f) => [escapeHtml(f.title), f.status, fmt(f.forecastMinor), "unknown — no realized-value link yet"]))}
<h2>Experiments</h2>
<p>${escapeHtml(dashboard.experiments.note)}</p>
<h2>Recent traces</h2>
${table(["Execution", "Step", "State", "Plan", "Opportunity"], dashboard.traces.map((t) => [t.executionId.slice(0, 8), t.stepKind, t.state, `${t.planId.slice(0, 8)} (${t.planStatus})`, t.opportunityTitle ? escapeHtml(t.opportunityTitle) : "—"]))}
${windowForm("/admin/analytics/ai", q)}
<p><a href="/admin/analytics/export?kind=ai&format=csv${q.from ? `&from=${encodeURIComponent(q.from)}` : ""}${q.to ? `&to=${encodeURIComponent(q.to)}` : ""}">Download this dashboard as CSV</a></p>
<p><a href="/admin/analytics">Back to analytics</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "AI dashboard", body }) };
}

async function customCreateRoute(client, orgId, { form, memberId, traceId }) {
  const name = (form.get("name") ?? "").trim();
  const kind = form.get("kind") ?? "products";
  const columns = (form.get("columns") ?? "").split(",").map((c) => c.trim()).filter(Boolean);
  try {
    const report = await createCustomReport(client, orgId, { name, kind, config: columns.length > 0 ? { columns } : {} });
    await writeAdminAudit(client, { orgId, memberId, entityType: "custom_report", entityId: report.id, action: "custom_report_created", details: { name, kind }, traceId });
    return { status: 303, redirect: `/admin/analytics/custom/${report.id}` };
  } catch (error) {
    return analyticsCustomPage(client, orgId, { searchParams: new URLSearchParams() }, error.message);
  }
}

async function customDeleteRoute(client, orgId, { form, memberId, traceId, reportId }) {
  await deleteCustomReport(client, orgId, reportId);
  await writeAdminAudit(client, { orgId, memberId, entityType: "custom_report", entityId: reportId, action: "custom_report_deleted", details: {}, traceId });
  return { status: 303, redirect: "/admin/analytics/custom" };
}

async function exportDownloadRoute(client, orgId, url) {
  const kind = url.searchParams.get("kind") ?? "products";
  const format = url.searchParams.get("format") ?? "csv";
  const custom = url.searchParams.get("custom") || null;
  const q = reportWindow(url);
  try {
    const out = await exportReport(client, orgId, { kind, from: q.from, to: q.to, currency: q.currency, format, customReportId: custom });
    return { status: 200, bytes: out.bytes, contentType: out.contentType, filename: out.filename };
  } catch (error) {
    const orgName = await getOrgName(client, orgId);
    return { status: 400, html: renderAdminPage({ orgName, title: "Export failed", body: `<p>${escapeHtml(error.message)}</p><p><a href="/admin/analytics">Back to analytics</a></p>` }) };
  }
}

// Phase 4 v2 — the 23 /ai/* pages (design doc §4), served under
// /admin/ai/<slug>. Every page is owner-gated (the same admin
// gate as /admin) and reads real data; where a system is not
// built yet the page says so instead of inventing a number.

const AI_PAGES = [
  ["command-center", "Command center"],
  ["strategy", "Strategy"],
  ["opportunities", "Opportunities"],
  ["product-lab", "Product lab"],
  ["launches", "Launches"],
  ["simulations", "Simulations"],
  ["evaluations", "Self-evaluation"],
  ["incidents", "Incidents"],
  ["truth", "Financial truth"],
  ["suppliers", "Suppliers"],
  ["pricing", "Pricing"],
  ["marketing", "Marketing"],
  ["store-optimizer", "Store optimizer"],
  ["seo", "SEO"],
  ["finance", "Finance"],
  ["customers", "Customers"],
  ["workflows", "Workflows"],
  ["experiments", "Experiments"],
  ["decisions", "Decisions"],
  ["activity", "Activity"],
  ["approvals", "Approvals"],
  ["memory", "Memory"],
  ["reports", "Reports"],
  ["voice", "Voice"],
  ["connectors", "Connectors"],
  ["settings", "Settings"],
  ["health", "Health"],
];

function aiNav(slug) {
  return `<p>${AI_PAGES.map(([s, label]) => s === slug ? `<strong>${label}</strong>` : `<a href="/admin/ai/${s}">${label}</a>`).join(" · ")}</p>`;
}

async function aiSectionPage(client, orgId, url, slug, error = null) {
  const orgName = await getOrgName(client, orgId);
  const page = AI_PAGES.find(([s]) => s === slug);
  if (!page) return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This AI page does not exist.</p>" }) };
  if (slug === "command-center") return aiCommandCenterPage(client, orgId);
  if (slug === "settings") return aiPoliciesPage(client, orgId, url, error);
  const render = AI_SECTION_RENDERERS[slug];
  let body;
  try {
    body = await render(client, orgId, url);
  } catch (err) {
    body = `<p><strong>Not shown:</strong> ${escapeHtml(err.message)}</p>`;
  }
  const html = `${aiNav(slug)}
<h1>${page[1]}</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${body}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `AI — ${page[1]}`, body: html }) };
}

const AI_SECTION_RENDERERS = {
  async strategy(client, orgId) {
    const policy = await getActivePolicy(client, orgId);
    const { rows: plans } = await client.query("SELECT status, COUNT(*)::int AS n FROM ai_action_plans GROUP BY status ORDER BY status");
    const { rows: opps } = await client.query("SELECT status, COUNT(*)::int AS n FROM ai_opportunities GROUP BY status ORDER BY status");
    return `<p>Goals, plans and priorities. The active authority policy is the strategy's guardrail — the manager never acts outside it.</p>
${policy ? `<p>Authority mode: <strong>${escapeHtml(policy.authorityMode)}</strong> · margin floor ${policy.marginFloorBps ?? "—"} bps · daily ad budget ${policy.dailyAdBudgetMinor === null || policy.dailyAdBudgetMinor === undefined ? "—" : `${policy.dailyAdBudgetMinor / 100}`}</p>` : "<p>No authority policy is set yet — set one under Settings before any plan runs.</p>"}
<h2>Plans by status</h2>${table(["Status", "Count"], plans.map((p) => [p.status, p.n]))}
<h2>Opportunities by status</h2>${table(["Status", "Count"], opps.map((o) => [o.status, o.n]))}
<p>Written business goals are not stored yet — the manager works from the policy and the opportunities above. (v2 gap, stated, not invented.)</p>`;
  },

  async opportunities(client, orgId) {
    const opps = await listOpportunities(client, orgId);
    return `<p>Product and market opportunities — the Radar's output plus anything raised by hand. Scores carry their inputs; open one to see them.</p>
<form method="post" action="/admin/ai/opportunities/scan"><button type="submit">Run the Opportunity Radar now</button></form>
${table(["Title", "Source", "Status", "Scores"], opps.map((o) => [`<a href="/admin/ai/opportunities/${o.id}">${escapeHtml(o.title)}</a>`, escapeHtml(o.source), o.status, `demand ${o.scores?.demand ?? "?"} · profit ${o.scores?.profitability ?? "?"} · risk ${o.scores?.risk ?? "?"}`]))}`;
  },

  async ["product-lab"](client, orgId, url) {
    const q = reportWindow(url);
    const report = await getProductReport(client, orgId, { from: q.from, to: q.to, currency: q.currency });
    const { rows: radar } = await client.query("SELECT id, title, status FROM ai_opportunities WHERE source LIKE 'radar:%' ORDER BY created_at DESC LIMIT 10");
    return `<p>Product research and validation — the best-margin variants first, with the Radar's read on each.</p>
${table(["Product", "Variant", "Units", "Revenue", "Contribution"], report.variants.slice(0, 10).map((v) => [escapeHtml(v.productName), escapeHtml(v.sku), v.units, `${q.currency} ${(v.revenueMinor / 100).toFixed(2)}`, v.contributionMinor === null ? "unknown" : `${q.currency} ${(v.contributionMinor / 100).toFixed(2)}`]))}
<h2>Radar opportunities</h2>${table(["Title", "Status"], radar.map((r) => [`<a href="/admin/ai/opportunities/${r.id}">${escapeHtml(r.title)}</a>`, r.status]))}
${windowForm("/admin/ai/product-lab", q)}`;
  },

  async launches(client, orgId) {
    const { rows: plans } = await client.query("SELECT id, status, created_at FROM ai_action_plans ORDER BY created_at DESC LIMIT 20");
    return `<p>Product launch pipeline — the 9-step flow's state is the plan's status and its steps. A plan moves only through its state machine, and a money step waits for the owner's yes.</p>
${table(["Plan", "Status", "Created"], plans.map((p) => [`<a href="/admin/ai/plans/${p.id}">${p.id.slice(0, 8)}</a>`, p.status, new Date(p.created_at).toLocaleString()]))}
<h2>Launch flows</h2>
${table(["Launch", "Status", "Steps done"], (await client.query("SELECT id, name, status, steps FROM ai_launch_flows ORDER BY created_at DESC LIMIT 20")).rows.map((f) => [`<a href="/admin/ai/launches/${f.id}">${escapeHtml(f.name)}</a>`, f.status, `${f.steps.filter((x) => x.status === "done").length} / 9`]))}
<h2>Start a launch flow</h2>
<p>Step 7 never publishes without the owner's yes — a policy that does not allow an autonomous launch opens an alert instead.</p>
<form method="post" action="/admin/ai/launches">
<label>Name <input name="name" required maxlength="200"></label>
<label>Store ID <input name="store_id" required></label>
<label>Product ID (optional) <input name="product_id"></label>
<button type="submit">Create launch flow (draft)</button>
</form>`;
  },

  async simulations(client, orgId) {
    const sims = await listSimulations(client, orgId, { limit: 20 });
    return `<p>The Digital Business Twin simulates an outcome before the business acts — from a point-in-time snapshot of real facts. A simulation never changes the business; an unknown input produces an unknown output, never a guessed forecast.</p>
${table(["Simulation", "Kind", "Status", "Verdict", "Contribution / unit", "Created"], sims.map((x) => [`<a href="/admin/ai/simulations/${x.id}">${escapeHtml(x.name)}</a>`, escapeHtml(x.kind), x.status, x.outputs?.verdict ?? "—", x.outputs?.contributionPerUnitMinor === null || x.outputs?.contributionPerUnitMinor === undefined ? "—" : `${x.outputs.contributionPerUnitMinor / 100}`, new Date(x.created_at).toLocaleString()]))}
<h2>Run a launch simulation</h2>
<p>Price and landed cost are required; the PSP fee, expected units and ad spend may be left blank — the Twin then says "unknown" for what it cannot compute.</p>
<form method="post" action="/admin/ai/simulations">
<label>Name <input name="name" required maxlength="200"></label>
<label>Store ID (optional) <input name="store_id"></label>
<label>Price (minor units) <input name="price_minor" required inputmode="numeric"></label>
<label>Landed cost (minor units) <input name="landed_cost_minor" required inputmode="numeric"></label>
<label>PSP fee per unit (minor units, optional) <input name="psp_fee_minor" inputmode="numeric"></label>
<label>Expected units (optional) <input name="expected_units" inputmode="numeric"></label>
<label>Ad spend (minor units, optional) <input name="ad_spend_minor" inputmode="numeric"></label>
<button type="submit">Run simulation</button>
</form>`;
  },

  async evaluations(client, orgId) {
    const { rules, overall } = await getAccuracy(client, orgId, {});
    const weights = await listRuleWeights(client, orgId);
    const predictions = await listPredictions(client, orgId, { limit: 20 });
    const openForms = predictions.filter((x) => x.status === "open").map((x) => `<form method="post" action="/admin/ai/evaluations/record-actual">
<input type="hidden" name="prediction_id" value="${x.id}">
<label>Actual for ${escapeHtml(x.rule)} (${escapeHtml(x.id.slice(0, 8))}) — value (minor units, whole number) <input name="actual_value" inputmode="numeric"></label>
<label>or direction <select name="actual_direction"><option value=""></option><option value="up">up</option><option value="down">down</option></select></label>
<label>or outcome <input name="actual_outcome"></label>
<button type="submit">Record actual</button>
</form>`).join("");
    return `<p>The AI grades its own forecasts: every prediction is recorded, and when the actual outcome arrives the accuracy is computed per rule, per department, per window. A rule with too little evidence is skipped, never guessed at; a rule that keeps missing is flagged and its weight is lowered.</p>
<h2>Accuracy (all resolved predictions)</h2>
<p>Resolved: ${overall.n} · hits: ${overall.hits} · hit rate: ${overall.hitRate === null ? "—" : `${(overall.hitRate * 100).toFixed(1)}%`} · calibration: ${overall.calibration === null ? "—" : overall.calibration.toFixed(2)}</p>
${table(["Rule", "Department", "Resolved", "Hits", "Hit rate", "Mean abs error", "Mean rel error"], rules.map((r) => [escapeHtml(r.rule), escapeHtml(r.department), r.n, r.hits, r.hitRate === null ? "—" : `${(r.hitRate * 100).toFixed(1)}%`, r.meanAbsError === null ? "—" : r.meanAbsError.toFixed(2), r.meanRelError === null ? "—" : `${(r.meanRelError * 100).toFixed(1)}%`]))}
<h2>Rule weights</h2>
${table(["Rule", "Department", "Weight", "Status", "Last n", "Last hit rate", "Evaluated"], weights.map((w) => [escapeHtml(w.rule), escapeHtml(w.department), Number(w.weight).toFixed(2), escapeHtml(w.status), w.last_n ?? "—", w.last_hit_rate === null ? "—" : `${(Number(w.last_hit_rate) * 100).toFixed(1)}%`, w.evaluated_at ? new Date(w.evaluated_at).toLocaleString() : "—"]))}
<form method="post" action="/admin/ai/evaluations/evaluate"><button type="submit">Re-evaluate rule weights (last 30 days)</button></form>
<form method="post" action="/admin/ai/evaluations/expire"><button type="submit">Expire predictions past their horizon</button></form>
<h2>Predictions</h2>
${table(["Prediction", "Subject", "Rule", "Department", "Status", "Forecast", "Actual", "Hit", "Created"], predictions.map((x) => [escapeHtml(x.id.slice(0, 8)), `${escapeHtml(x.subject_type)}:${x.subject_id ? escapeHtml(x.subject_id.slice(0, 8)) : "—"}`, escapeHtml(x.rule), escapeHtml(x.department), escapeHtml(x.status), escapeHtml(JSON.stringify(x.predicted_value)), x.actual_value ? escapeHtml(JSON.stringify(x.actual_value)) : "—", x.accuracy?.hit === undefined ? "—" : String(x.accuracy.hit), new Date(x.created_at).toLocaleString()]))}
${openForms ? `<h2>Record an actual</h2>${openForms}` : ""}`;
  },

  async incidents(client, orgId) {
    const incidents = await listIncidents(client, orgId, { limit: 20 });
    const probes = await listProbes(client, orgId, { limit: 20 });
    const forms = incidents.filter((x) => ["open", "investigating", "recovering", "failed"].includes(x.status)).map((x) => `<form method="post" action="/admin/ai/incidents/${x.id}/recover">
<input type="hidden" name="incident_id" value="${x.id}">
<label>Recover ${escapeHtml(x.probe)} (${escapeHtml(x.id.slice(0, 8))}) — action <select name="action"><option value="retry">retry</option><option value="failover">failover</option><option value="rollback">rollback</option><option value="escalate">escalate</option></select></label>
<button type="submit">Attempt recovery</button>
</form>
<form method="post" action="/admin/ai/incidents/${x.id}/ignore"><input type="hidden" name="incident_id" value="${x.id}"><button type="submit">Ignore incident</button></form>`).join("");
    return `<p>The system probes itself — checkout, PSP, supplier sync, webhook inbox, settlements, AI jobs, stuck payments. A failing probe opens an incident with its diagnosis; a recovery is attempted, recorded, and judged by re-running the probe. Money-moving recoveries need a bounded-autonomy policy.</p>
<form method="post" action="/admin/ai/incidents/run"><button type="submit">Run all probes now</button></form>
<h2>Incidents</h2>
${table(["Incident", "Probe", "Severity", "Status", "Title", "Created"], incidents.map((x) => [escapeHtml(x.id.slice(0, 8)), escapeHtml(x.probe), escapeHtml(x.severity), escapeHtml(x.status), escapeHtml(x.title), new Date(x.created_at).toLocaleString()]))}
<h2>Latest probe runs</h2>
${table(["Probe", "Status", "Details", "Checked"], probes.map((x) => [escapeHtml(x.probe), escapeHtml(x.status), escapeHtml(JSON.stringify(x.details)), new Date(x.checked_at).toLocaleString()]))}
${forms ? `<h2>Recover or ignore</h2>${forms}` : ""}`;
  },

  async truth(client, orgId) {
    const truth = await listDailyTruth(client, orgId, { limit: 20 });
    const supplierTruth = await listSupplierTruth(client, orgId, { limit: 20 });
    const runs = await listReconciliationRuns(client, orgId, { limit: 20 });
    const today = new Date().toISOString().slice(0, 10);
    return `<p>Reconciled profitability, not raw sales. Each day's rollup is built from complete order margins only — a partial margin or a missing FX rate counts as unknown, never zero. A reconciliation run compares the day's orders against the settlement batches, the ledger, and the ad metrics; it is reconciled only when every delta is zero and nothing is unknown.</p>
<form method="post" action="/admin/ai/truth/reconcile"><label>Date <input type="date" name="date" value="${today}"></label> <label>Reporting currency <input name="currency" value="USD" maxlength="3"></label> <button type="submit">Reconcile day</button></form>
<h2>Daily truth (per store)</h2>
${table(["Store", "Date", "Currency", "Revenue", "Cost", "Freight", "Tax", "PSP fees", "Refunds", "Chargebacks", "Ad spend", "Profit", "Orders", "Unknowns"], truth.map((x) => [escapeHtml(x.store_id.slice(0, 8)), escapeHtml(x.date), escapeHtml(x.currency), x.revenue_minor, x.supplier_cost_minor, x.freight_minor, x.tax_minor, x.psp_fees_minor, x.refunds_minor, x.chargebacks_minor, x.ad_spend_minor, x.profit_minor, x.orders_count, x.unknowns_count]))}
<h2>Supplier truth</h2>
${table(["Store", "Supplier", "Date", "Currency", "Revenue", "Cost", "Profit", "Orders", "Unknowns"], supplierTruth.map((x) => [escapeHtml(x.store_id.slice(0, 8)), escapeHtml(x.supplier_id.slice(0, 8)), escapeHtml(x.date), escapeHtml(x.currency), x.revenue_minor, x.supplier_cost_minor, x.profit_minor, x.orders_count, x.unknowns_count]))}
<h2>Reconciliation runs</h2>
${table(["Date", "Currency", "Status", "Checked", "Matched", "Variance", "Variance (minor)", "Details"], runs.map((x) => [escapeHtml(x.date), escapeHtml(x.currency), escapeHtml(x.status), x.orders_checked, x.orders_matched, x.orders_variance, x.variance_minor, escapeHtml(JSON.stringify(x.details))]))}`;
  },

  async suppliers(client, orgId) {
    const suppliers = await listSuppliers(client, orgId);
    const rows = [];
    for (const s of suppliers) {
      const caps = await listSupplierCapabilities(client, orgId, s.id);
      rows.push([escapeHtml(s.name), escapeHtml(s.adapter), caps.filter((c) => c.status === "verified_live" || c.status === "verified_sandbox").length, caps.length]);
    }
    return `<p>Supplier optimization — every adapter is gated by its verified capabilities; no method runs unverified.</p>
${table(["Supplier", "Adapter", "Verified capabilities", "Total"], rows)}
<p><a href="/admin/suppliers">Manage suppliers</a></p>`;
  },

  async pricing(client, orgId, url) {
    const q = reportWindow(url);
    const report = await getProductReport(client, orgId, { from: q.from, to: q.to, currency: q.currency });
    const policy = await getActivePolicy(client, orgId);
    return `<p>Price and margin intelligence — contribution per variant, never a margin with a missing input.</p>
${policy ? `<p>Margin floor: ${policy.marginFloorBps ?? "—"} bps · price bounds: ${policy.priceMinBps ?? "—"}–${policy.priceMaxBps ?? "—"} bps.</p>` : "<p>No authority policy is set yet.</p>"}
${table(["Product", "Variant", "Units", "Contribution"], report.variants.slice(0, 10).map((v) => [escapeHtml(v.productName), escapeHtml(v.sku), v.units, v.contributionMinor === null ? "unknown" : `${q.currency} ${(v.contributionMinor / 100).toFixed(2)}`]))}
${windowForm("/admin/ai/pricing", q)}`;
  },

  async marketing(client, orgId, url) {
    const q = reportWindow(url);
    const report = await getCampaignReport(client, orgId, { from: q.from, to: q.to });
    const { rows: recs } = await client.query("SELECT id, kind, title, status FROM ad_recommendations ORDER BY updated_at DESC LIMIT 10");
    return `<p>Campaign optimization — CTR and ROAS from the stored metrics; a recommendation never spends anything on its own.</p>
${table(["Campaign", "Platform", "Spend", "Revenue", "ROAS"], report.campaigns.map((c) => [escapeHtml(c.name), c.platform, `${c.currency} ${(c.spendMinor / 100).toFixed(2)}`, `${c.currency} ${(c.revenueMinor / 100).toFixed(2)}`, c.roas === null ? "—" : c.roas.toFixed(2)]))}
${report.seo.status === "no_source" ? `<p>${escapeHtml(report.seo.note)}</p>` : ""}
<h2>Recommendations</h2>${table(["Title", "Kind", "Status"], recs.map((r) => [escapeHtml(r.title), r.kind, r.status]))}
${windowForm("/admin/ai/marketing", q)}`;
  },

  async ["store-optimizer"](client, orgId, url) {
    const q = reportWindow(url);
    const funnel = await getFunnel(client, orgId, { from: q.from, to: q.to });
    const { rows: experiments } = await client.query("SELECT id, name, status FROM ai_experiments ORDER BY created_at DESC LIMIT 10");
    return `<p>Design and CRO suggestions — the funnel first, then what the Experimentation Lab is testing.</p>
${table(["Step", "Count", "Conversion"], funnel.steps.map((s) => [s.label, s.count === null ? "unknown" : s.count, s.conversionFromPrevious === null ? "—" : `${(s.conversionFromPrevious * 100).toFixed(1)}%`]))}
<h2>Experiments</h2>${table(["Name", "Status"], experiments.map((e) => [`<a href="/admin/ai/experiments/${e.id}">${escapeHtml(e.name)}</a>`, e.status]))}
${windowForm("/admin/ai/store-optimizer", q)}`;
  },

  async seo(client, orgId) {
    const { rows: locales } = await client.query("SELECT code, name FROM store_locales ORDER BY code LIMIT 30");
    return `<p>Content, indexing, SEO health.</p>
<p>No search-console source is connected, so SEO positions, clicks and impressions are not shown — a number here would be invented.</p>
<h2>Store locales</h2>${table(["Code", "Name"], locales.map((l) => [l.code, escapeHtml(l.name)]))}`;
  },

  async finance(client, orgId, url) {
    const q = reportWindow(url);
    const report = await getFinanceReport(client, orgId, { from: q.from, to: q.to, currency: q.currency });
    const dashboard = await getAiDashboard(client, orgId, { from: q.from, to: q.to });
    const fmt = (minor) => `${q.currency} ${(minor / 100).toFixed(2)}`;
    return `<p>Profit and cash flow — deterministic, from the same records the finance report reads.</p>
<p>Captured: <strong>${fmt(report.providers.reduce((s, p) => s + p.capturedMinor, 0))}</strong> · refunded: ${fmt(report.refundedMinor)} (${report.refundCount}) · chargebacks: ${report.chargebackCount} · settlements: ${report.settlements.length} batch(es).</p>
<p><strong>Realized margin ${fmt(report.realizedMarginMinor)}</strong> — ${report.completeMargins} complete, ${report.partialMargins} partial.</p>
<h2>Settlements (expected vs received)</h2>${table(["Batch", "Provider", "Status", "Expected payout", "Payout difference"], report.settlements.map((b) => [escapeHtml(b.batchId), b.provider, escapeHtml(b.status), fmt(b.expectedPayoutMinor), b.payoutDeltaMinor === 0 ? "0" : fmt(b.payoutDeltaMinor)]))}
<h2>Risk</h2>
<form method="post" action="/admin/ai/risk/run"><button type="submit">Run the risk assessment now</button></form>
<p>The assessment scores refunds, chargebacks, settlements, orphaned events and late facts from the same records — and opens one alert per high area.</p>
<p>AI cost in this window: ${q.currency} ${(dashboard.cost.knownCostMinor / 100).toFixed(2)} known${dashboard.cost.unknownCostJobs > 0 ? `, ${dashboard.cost.unknownCostJobs} job(s) without a recorded cost` : ""}.</p>
${windowForm("/admin/ai/finance", q)}
<p><a href="/admin/analytics/finance">Full finance report</a></p>
<h2>True Profit</h2>
${await (async () => {
  const profit = await getTrueProfit(client, orgId, { from: q.from, to: q.to, currency: q.currency });
  const breakEven = await getBreakEvenAdCost(client, orgId, { from: q.from, to: q.to, currency: q.currency });
  const fmt = (minor) => `${q.currency} ${(minor / 100).toFixed(2)}`;
  return `<p>Realized margin ${fmt(profit.realizedMarginMinor)} (${profit.completeMargins} complete, ${profit.partialMargins} partial — partial orders are counted, not folded in) − ad spend ${fmt(profit.adSpendMinor)} − AI cost ${fmt(profit.aiCostKnownMinor)}${profit.aiCostUnknownJobs > 0 ? ` (${profit.aiCostUnknownJobs} job(s) without a recorded cost)` : ""} − chargeback fees ${fmt(profit.chargebackFeesMinor)} = <strong>True Profit ${fmt(profit.trueProfitMinor)}</strong>.</p>
<h3>Break-even ad cost per unit</h3>${table(["Product", "Variant", "Break-even per unit"], breakEven.variants.map((v) => [escapeHtml(v.productName), escapeHtml(v.sku), v.breakEvenPerUnitMinor === null ? `unknown — ${escapeHtml(v.reason)}` : fmt(v.breakEvenPerUnitMinor)]))}`;
})()}
<h2>Cash flow</h2>
<p>Expected (what the PSP said it would pay) vs received (what arrived), the cash in the window, and the runway in days. A runway is only stated when there is burn to divide by.</p>
<form method="post" action="/admin/ai/cashflow/snapshot"><button type="submit">Take a cash-flow snapshot (30 days)</button></form>
${table(["Period", "Expected", "Received", "Cash", "Daily burn", "Runway (days)"], (await listCashFlowSnapshots(client, orgId, {})).map((c) => [`${new Date(c.period_start).toLocaleDateString()} – ${new Date(c.period_end).toLocaleDateString()}`, `${q.currency} ${(c.expected_minor / 100).toFixed(2)}`, `${q.currency} ${(c.received_minor / 100).toFixed(2)}`, `${q.currency} ${(c.cash_minor / 100).toFixed(2)}`, `${q.currency} ${(c.daily_burn_minor / 100).toFixed(2)}`, c.runway_days === null ? "not stated" : String(c.runway_days)]))}`;
  },

  async customers(client, orgId, url) {
    const q = reportWindow(url);
    const cohorts = await getCohorts(client, orgId, { currency: q.currency });
    return `<p>Customer intelligence — cohorts by first-order month.</p>
${table(["Cohort", "Customers", "Repeat", "Repeat rate", "Orders", "Revenue"], cohorts.map((c) => [c.cohort, c.customers, c.repeatCustomers, `${(c.repeatRate * 100).toFixed(1)}%`, c.orders, `${q.currency} ${(c.revenueMinor / 100).toFixed(2)}`]))}
${windowForm("/admin/ai/customers", q)}`;
  },

  async workflows(client, orgId) {
    const { rows: agents } = await client.query("SELECT department, model, status FROM ai_agents ORDER BY department");
    const { rows: executions } = await client.query("SELECT step_kind, state, COUNT(*)::int AS n FROM ai_executions GROUP BY step_kind, state ORDER BY step_kind, state");
    const { rows: workflows } = await client.query("SELECT id, name, trigger, status, last_run_at FROM ai_workflows ORDER BY created_at DESC LIMIT 20");
    return `<p>Automation builder — one orchestration engine, 20 department specialists, and the executions it ran.</p>
${table(["Department", "Model", "Status"], agents.map((a) => [a.department, escapeHtml(a.model), a.status]))}
<h2>Workflows</h2>${table(["Name", "Trigger", "Status", "Last run"], workflows.map((w) => [`<a href="/admin/ai/workflows/${w.id}">${escapeHtml(w.name)}</a>`, escapeHtml(w.trigger), w.status, w.last_run_at ? new Date(w.last_run_at).toLocaleString() : "never"]))}
<h2>Create a workflow</h2>
<p>A workflow runs only the safe actions (alert, opportunity, memory, event). A money action is refused at creation.</p>
<form method="post" action="/admin/ai/workflows">
<label>Name <input name="name" required maxlength="200"></label>
<label>Trigger <select name="trigger"><option value="order_placed">Order placed</option><option value="refund_spike">Refund spike</option><option value="roas_drop">ROAS drop</option><option value="opportunity_found">Opportunity found</option><option value="risk_high">Risk high</option><option value="schedule_daily">Daily schedule</option></select></label>
<label>Conditions (JSON list, e.g. [{"metric":"open_alerts","operator":">=","value":1}]) <input name="conditions" value='[]'></label>
<label>Actions (JSON list, e.g. [{"kind":"create_alert","message":"Watch"}]) <input name="actions" value='[]'></label>
<button type="submit">Create workflow (draft)</button>
</form>
<h2>Executions by step and state</h2>${table(["Step", "State", "Count"], executions.map((e) => [e.step_kind, e.state, e.n]))}`;
  },

  async experiments(client, orgId) {
    const { rows: experiments } = await client.query("SELECT id, name, hypothesis, metric, status, created_at FROM ai_experiments ORDER BY created_at DESC LIMIT 20");
    return `<p>A/B tests and outcomes — a winner is named only on enough samples; anything else says so.</p>
${table(["Name", "Metric", "Status", "Created"], experiments.map((e) => [`<a href="/admin/ai/experiments/${e.id}">${escapeHtml(e.name)}</a>`, e.metric, e.status, new Date(e.created_at).toLocaleString()]))}
<h2>Start a new experiment</h2>
<form method="post" action="/admin/ai/experiments">
<label>Name <input name="name" required maxlength="200"></label>
<label>Hypothesis <input name="hypothesis" required maxlength="1000"></label>
<label>Metric <select name="metric"><option value="conversion">Conversion</option><option value="revenue_per_visitor">Revenue per visitor</option><option value="click_through">Click-through</option></select></label>
<label>Variant A (JSON) <input name="variant_a" value='{}'></label>
<label>Variant B (JSON) <input name="variant_b" value='{}'></label>
<label>Traffic to B (%) <input name="traffic_split_b" value="50"></label>
<button type="submit">Create experiment (draft)</button>
</form>`;
  },

  async decisions(client, orgId) {
    const dashboard = await getAiDashboard(client, orgId, {});
    return `<p>AI decisions and explanations — every execution links to the plan it ran and the opportunity that motivated it.</p>
${table(["Execution", "Step", "State", "Plan", "Opportunity"], dashboard.traces.map((t) => [t.executionId.slice(0, 8), t.stepKind, t.state, `${t.planId.slice(0, 8)} (${t.planStatus})`, t.opportunityTitle ? escapeHtml(t.opportunityTitle) : "—"]))}
<h2>Forecast vs actual</h2>${table(["Opportunity", "Status", "Forecast", "Actual"], dashboard.forecastsVsActual.map((f) => [escapeHtml(f.title), f.status, `${f.forecastMinor / 100}`, "unknown — no realized-value link yet"]))}
<h2>Decision records</h2>
<p>Every executed step is recorded with the evidence it ran on. A decision without evidence is refused.</p>
${table(["Decision", "Department", "Outcome", "Evidence", ""], (await listDecisions(client, orgId, {})).map((d) => [escapeHtml(d.decision), d.department, d.outcome, escapeHtml(JSON.stringify(d.evidence).slice(0, 120)), d.outcome === "pending" ? `<form method="post" action="/admin/ai/decisions/${d.id}/outcome"><input type="hidden" name="outcome" value="confirmed"><button type="submit">Confirm</button></form> <form method="post" action="/admin/ai/decisions/${d.id}/outcome"><input type="hidden" name="outcome" value="reversed"><button type="submit">Reverse</button></form>` : ""]))}`;
  },

  async activity(client, orgId) {
    const { rows: events } = await client.query("SELECT actor_type, actor_ref, entity_type, entity_id, action, created_at FROM audit_events ORDER BY created_at DESC LIMIT 30");
    return `<p>Execution timeline and logs — the audit trail is the log layer; every admin and AI action lands here.</p>
${table(["When", "Actor", "Action", "Entity"], events.map((e) => [new Date(e.created_at).toLocaleString(), `${e.actor_type}:${(e.actor_ref ?? "").slice(0, 8)}`, escapeHtml(e.action), `${e.entity_type}:${(e.entity_id ?? "").slice(0, 8)}`]))}
<h2>Agent conversation</h2>
<p>How the agents talk: one shared event log, in order. The CEO routes what is unprocessed.</p>
<form method="post" action="/admin/ai/events/route"><button type="submit">Route all unprocessed events now</button></form>
${table(["When", "Department", "Event", "Processed"], (await getAgentConversation(client, orgId, {})).map((e) => [new Date(e.created_at).toLocaleString(), e.department, escapeHtml(e.event_type), e.processed ? "yes" : "no"]))}
<h2>Publish an event</h2>
<form method="post" action="/admin/ai/events">
<label>Department <select name="department">${DEPARTMENTS.map((d) => `<option value="${d}">${d}</option>`).join("")}</select></label>
<label>Event type <input name="event_type" required maxlength="100"></label>
<label>Payload (JSON) <input name="payload" value='{}'></label>
<button type="submit">Publish event</button>
</form>`;
  },

  async approvals(client, orgId) {
    const pending = await listPendingApprovals(client, orgId);
    return `<p>Pending high-risk actions — a money step in supervised mode runs only with an approved approval for that execution.</p>
${table(["Approval", "Action", "Requested"], pending.map((a) => [`<a href="/admin/ai/approvals/${a.id}">${a.id.slice(0, 8)}</a>`, escapeHtml(a.action), new Date(a.created_at).toLocaleString()]))}`;
  },

  async memory(client, orgId) {
    const memories = await recallMemories(client, orgId, {});
    return `<p>Persistent business knowledge — every memory carries a source and a confidence; expired memories are not shown.</p>
${table(["Title", "Kind", "Confidence", "Source"], memories.map((m) => [escapeHtml(m.title), m.kind, m.confidence, escapeHtml(m.source)]))}
<h2>Record a memory</h2>
<form method="post" action="/admin/ai/memory">
<label>Title <input name="title" required maxlength="200"></label>
<label>Kind <select name="kind"><option value="fact">Fact</option><option value="decision">Decision</option><option value="lesson">Lesson</option><option value="goal">Goal</option><option value="supplier_note">Supplier note</option></select></label>
<label>Source (required — which record or run it came from) <input name="source" required maxlength="500"></label>
<label>Confidence 0-100 <input name="confidence" value="50"></label>
<label>Facts (JSON) <input name="facts" value='{}'></label>
<button type="submit">Record memory</button>
</form>`;
  },

  async reports(client, orgId) {
    return `<p>Daily, weekly, monthly reports — the analytics pages are the reports; the AI dashboard is the AI's own report.</p>
<ul>
<li><a href="/admin/analytics">Executive dashboard</a></li>
<li><a href="/admin/analytics/funnel">Funnel &amp; reconciliation</a></li>
<li><a href="/admin/analytics/products">Product report</a></li>
<li><a href="/admin/analytics/finance">Finance report</a></li>
<li><a href="/admin/analytics/cohorts">Cohorts &amp; campaigns</a></li>
<li><a href="/admin/analytics/quality">Data quality</a></li>
<li><a href="/admin/analytics/custom">Custom reports &amp; exports</a></li>
<li><a href="/admin/analytics/ai">AI dashboard</a></li>
</ul>
<h2>Morning brief</h2>
${await (async () => {
  const brief = await getMorningBrief(client, orgId, { currency: "USD" });
  const fmt = (minor) => `USD ${(minor / 100).toFixed(2)}`;
  return `<p><strong>${brief.date}</strong> — yesterday: ${brief.yesterday.orders} order(s), ${fmt(brief.yesterday.revenueMinor)} revenue, ${brief.yesterday.refunds} refund(s), ${brief.yesterday.chargebacks} chargeback(s).</p>
<p>Risk: <strong>${brief.risk.level}</strong> (${brief.risk.overall}, worst area ${brief.risk.worstArea}) · AI cost ${fmt(brief.aiCostKnownMinor)} known${brief.aiCostUnknownJobs > 0 ? `, ${brief.aiCostUnknownJobs} job(s) without a recorded cost` : ""} · ${brief.openOpportunities} open opportunities · ${brief.pendingApprovals} pending approvals · ${brief.openAlerts} open alerts.</p>
${brief.topOpportunities.length > 0 ? table(["Top opportunity", "Source"], brief.topOpportunities.map((o) => [`<a href="/admin/ai/opportunities/${o.id}">${escapeHtml(o.title)}</a>`, escapeHtml(o.source)])) : "<p>No open opportunities.</p>"}`;
})()}`;
  },

  async voice(client, orgId) {
    const { rows: assets } = await client.query("SELECT v.id, v.title, v.status, s.name AS store_name FROM voice_assets v JOIN stores s ON s.id = v.store_id ORDER BY v.created_at DESC LIMIT 20");
    return `<p>Voice assistant — the Phase 6 H voice assets. Real audio needs a TTS provider; the player renders only when an audio URL exists.</p>
${table(["Title", "Store", "Status"], assets.map((a) => [escapeHtml(a.title), escapeHtml(a.store_name), a.status]))}
<p><a href="/admin/voice">Manage voice assets</a></p>`;
  },

  async connectors(client, orgId) {
    const suppliers = await listSuppliers(client, orgId);
    const { rows: providers } = await client.query("SELECT DISTINCT provider FROM payment_intents");
    return `<p>External integrations — the registry's health: what is connected, what is verified, and what is not.</p>
<h2>Suppliers</h2>${table(["Supplier", "Adapter"], suppliers.map((s) => [escapeHtml(s.name), escapeHtml(s.adapter)]))}
<h2>Payment providers seen</h2>${table(["Provider"], providers.map((p) => [escapeHtml(p.provider)]))}
<p>AI providers: <code>test</code> only — any other provider is refused at creation (fail-closed). Google Merchant Center: not connected — price and availability consistency cannot be checked until it is.</p>
<h2>Integration Registry</h2>
<p>A status is only ever what was actually checked. <code>connected</code> means a live check passed; <code>needs_credential</code> means the connection needs a key or login Harshal holds and was not attempted; <code>not_configured</code> means nobody asked for it yet.</p>
<form method="post" action="/admin/ai/integrations/seed"><button type="submit">Seed the registry</button></form>
${table(["Integration", "Kind", "Status", "Last check", "Note", ""], (await listIntegrations(client, orgId)).map((i) => [escapeHtml(i.name), i.kind, i.status, i.last_check_at ? new Date(i.last_check_at).toLocaleString() : "never", escapeHtml(i.last_check_note ?? ""), `<form method="post" action="/admin/ai/integrations/${i.id}/check"><button type="submit">Check now</button></form>`]))}`;
  },

  async health(client, orgId) {
    const { rows: [db] } = await client.query("SELECT 1 AS ok");
    // schema_migrations exists only where the deploy migrate script
    // ran (staging/production); the test database applies the files
    // directly. A missing table is stated, not invented.
    const { rows: [migrationTable] } = await client.query("SELECT to_regclass('public.schema_migrations') AS name");
    const migrations = migrationTable.name
      ? (await client.query("SELECT COUNT(*)::int AS n FROM schema_migrations")).rows[0]
      : { n: "not recorded" };
    const { rows: [transitions] } = await client.query("SELECT COUNT(*)::int AS n FROM state_transitions");
    const { rows: [alerts] } = await client.query("SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE severity = 'critical' AND status = 'open')::int AS critical FROM ai_alerts");
    return `<p>API, workflow and system health.</p>
${table(["Check", "Result"], [
  ["Database", db.ok === 1 ? "up" : "down"],
  ["Migrations applied", String(migrations.n)],
  ["State machine transitions", String(transitions.n)],
  ["Open alerts", `${alerts.open} (${alerts.critical} critical)`],
])}`;
  },
};

// Phase 4 v2.1 — orchestration admin: the workflows list and
// detail, the Integration Registry on the connectors page, the
// decision records on the decisions page, the morning brief on
// the reports page, True Profit on the finance page, and the
// agent conversation on the activity page.

async function aiWorkflowDetailPage(client, orgId, workflowId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [workflow] } = await client.query(
    "SELECT id, name, trigger, conditions, actions, status, last_run_at, last_run_result FROM ai_workflows WHERE id = $1",
    [workflowId],
  );
  if (!workflow) return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This workflow does not exist in your org.</p>" }) };
  const result = workflow.last_run_result;
  const body = `${aiNav("workflows")}
<h1>${escapeHtml(workflow.name)}</h1>
<p>Trigger: <strong>${escapeHtml(workflow.trigger)}</strong> · status: <strong>${workflow.status}</strong></p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h2>Conditions</h2>${table(["Metric", "Operator", "Value"], workflow.conditions.map((c) => [escapeHtml(c.metric), escapeHtml(c.operator), String(c.value)]))}
<h2>Actions</h2>${table(["Action"], workflow.actions.map((a) => [escapeHtml(a.kind)]))}
${result ? `<h2>Last run</h2><p>Fired: <strong>${result.fired ? "yes" : "no"}</strong> · ran ${result.ran.length} action(s)${result.blocked.length > 0 ? ` · blocked: ${escapeHtml(result.blocked.join("; "))}` : ""}</p>` : "<p>Never run.</p>"}
${workflow.status === "draft" ? `<form method="post" action="/admin/ai/workflows/${workflow.id}/activate"><button type="submit">Activate workflow</button></form>` : ""}
${workflow.status === "active" ? `<form method="post" action="/admin/ai/workflows/${workflow.id}/run"><button type="submit">Run now</button></form>
<form method="post" action="/admin/ai/workflows/${workflow.id}/pause"><button type="submit">Pause workflow</button></form>` : ""}
${workflow.status === "paused" ? `<form method="post" action="/admin/ai/workflows/${workflow.id}/activate"><button type="submit">Resume workflow</button></form>` : ""}
${workflow.status !== "retired" ? `<form method="post" action="/admin/ai/workflows/${workflow.id}/retire"><button type="submit">Retire workflow</button></form>` : ""}
<p><a href="/admin/ai/workflows">Back to workflows</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: workflow.name, body }) };
}

async function aiWorkflowCreateRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const workflow = await createWorkflow(client, orgId, {
      name: form.get("name") ?? "",
      trigger: form.get("trigger") ?? "schedule_daily",
      conditions: JSON.parse(form.get("conditions") || "[]"),
      actions: JSON.parse(form.get("actions") || "[]"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_workflow", entityId: workflow.id, action: "workflow_created", details: { name: workflow.name }, traceId });
    return { status: 303, redirect: `/admin/ai/workflows/${workflow.id}` };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "workflows", err.message);
  }
}

async function aiWorkflowActionRoute(client, orgId, { memberId, traceId, workflowId, action }) {
  try {
    if (action === "activate") await transitionWorkflow(client, orgId, workflowId, "active");
    else if (action === "pause") await transitionWorkflow(client, orgId, workflowId, "paused");
    else if (action === "retire") await transitionWorkflow(client, orgId, workflowId, "retired");
    else if (action === "run") {
      const to = new Date();
      const from = new Date(Date.now() - 30 * 86400e3);
      await runWorkflow(client, orgId, workflowId, { from: from.toISOString(), to: to.toISOString(), currency: "USD" });
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_workflow", entityId: workflowId, action: `workflow_${action}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/ai/workflows/${workflowId}` };
  } catch (err) {
    return aiWorkflowDetailPage(client, orgId, workflowId, err.message);
  }
}

async function aiRegistrySeedRoute(client, orgId, { memberId, traceId }) {
  await seedRegistry(client, orgId);
  await writeAdminAudit(client, { orgId, memberId, entityType: "ai_integration", entityId: null, action: "registry_seeded", details: {}, traceId });
  return { status: 303, redirect: "/admin/ai/connectors" };
}

async function aiIntegrationCheckRoute(client, orgId, { memberId, traceId, integrationId }) {
  try {
    const integration = await checkIntegration(client, orgId, integrationId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_integration", entityId: integration.id, action: "integration_checked", details: { status: integration.status }, traceId });
    return { status: 303, redirect: "/admin/ai/connectors" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "connectors", err.message);
  }
}

async function aiEventPublishRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const event = await publishAgentEvent(client, orgId, {
      department: form.get("department") ?? "ai_ceo",
      eventType: form.get("event_type") ?? "note",
      payload: JSON.parse(form.get("payload") || "{}"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_event", entityId: event.id, action: "event_published", details: { department: event.department }, traceId });
    return { status: 303, redirect: "/admin/ai/activity" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "activity", err.message);
  }
}

async function aiRouteEventsRoute(client, orgId, { memberId, traceId }) {
  const result = await routeUnprocessedEvents(client, orgId, {});
  await writeAdminAudit(client, { orgId, memberId, entityType: "ai_event", entityId: null, action: "events_routed", details: { count: result.count }, traceId });
  return { status: 303, redirect: "/admin/ai/activity" };
}

async function aiDecisionOutcomeRoute(client, orgId, { form, memberId, traceId, decisionId }) {
  try {
    await setDecisionOutcome(client, orgId, decisionId, form.get("outcome") ?? "confirmed");
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_decision", entityId: decisionId, action: "decision_outcome_set", details: { outcome: form.get("outcome") }, traceId });
    return { status: 303, redirect: "/admin/ai/decisions" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "decisions", err.message);
  }
}

// Phase 4 v2.2 — launch flow admin: the launches list, the
// detail page with the 9 steps, and the create/run routes.

async function aiLaunchDetailPage(client, orgId, flowId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const flow = await getLaunchFlow(client, orgId, flowId);
  const body = `${aiNav("launches")}
<h1>${escapeHtml(flow.name)}</h1>
<p>status: <strong>${flow.status}</strong></p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${table(["Step", "Status", "Result"], flow.steps.map((s) => [escapeHtml(s.name), s.status, escapeHtml(s.result ? JSON.stringify(s.result).slice(0, 200) : "—")]))}
${flow.status === "draft" ? `<form method="post" action="/admin/ai/launches/${flow.id}/start"><button type="submit">Start launch flow</button></form>` : ""}
${flow.status === "running" ? `<form method="post" action="/admin/ai/launches/${flow.id}/run"><button type="submit">Run all remaining steps</button></form>
<form method="post" action="/admin/ai/launches/${flow.id}/pause"><button type="submit">Pause flow</button></form>` : ""}
${flow.status === "paused" ? `<form method="post" action="/admin/ai/launches/${flow.id}/start"><button type="submit">Resume flow</button></form>` : ""}
${flow.status === "draft" ? `<form method="post" action="/admin/ai/launches/${flow.id}/cancel"><button type="submit">Cancel flow</button></form>` : ""}
<p><a href="/admin/ai/launches">Back to launches</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: flow.name, body }) };
}

async function aiLaunchCreateRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const flow = await createLaunchFlow(client, orgId, {
      storeId: form.get("store_id") || null,
      productId: form.get("product_id") || null,
      name: form.get("name") ?? "",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_launch_flow", entityId: flow.id, action: "launch_created", details: { name: flow.name }, traceId });
    return { status: 303, redirect: `/admin/ai/launches/${flow.id}` };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "launches", err.message);
  }
}

async function aiLaunchActionRoute(client, orgId, { memberId, traceId, flowId, action }) {
  try {
    if (action === "start") await transitionLaunchFlow(client, orgId, flowId, "running");
    else if (action === "pause") await transitionLaunchFlow(client, orgId, flowId, "paused");
    else if (action === "cancel") await transitionLaunchFlow(client, orgId, flowId, "cancelled");
    else if (action === "run") {
      const to = new Date();
      const from = new Date(Date.now() - 30 * 86400e3);
      const result = await runLaunchFlow(client, orgId, flowId, { from: from.toISOString(), to: to.toISOString(), currency: "USD" });
      if (result.status === "failed") return aiLaunchDetailPage(client, orgId, flowId, result.message);
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_launch_flow", entityId: flowId, action: `launch_${action}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/ai/launches/${flowId}` };
  } catch (err) {
    return aiLaunchDetailPage(client, orgId, flowId, err.message);
  }
}

async function aiSimulationDetailPage(client, orgId, simId, error = null) {
  const orgName = await getOrgName(client, orgId);
  let sim;
  try {
    sim = await getSimulation(client, orgId, simId);
  } catch (err) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Simulation not found", body: `<p>${escapeHtml(err.message)}</p>` }) };
  }
  const body = `${aiNav("simulations")}
<h1>${escapeHtml(sim.name)}</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p>Kind: <strong>${escapeHtml(sim.kind)}</strong> · Status: <strong>${escapeHtml(sim.status)}</strong> · Verdict: <strong>${escapeHtml(sim.outputs?.verdict ?? "—")}</strong></p>
<h2>Outputs</h2>
<pre>${escapeHtml(JSON.stringify(sim.outputs ?? {}, null, 2))}</pre>
<h2>Inputs</h2>
<pre>${escapeHtml(JSON.stringify(sim.inputs ?? {}, null, 2))}</pre>
<h2>Snapshot (point-in-time facts)</h2>
<pre>${escapeHtml(JSON.stringify(sim.snapshot ?? {}, null, 2))}</pre>
<p><a href="/admin/ai/simulations">Back to simulations</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Simulation — ${sim.name}`, body }) };
}




async function aiTruthReconcileRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const date = (form.get("date") ?? "").trim();
    const currency = (form.get("currency") ?? "USD").trim().toUpperCase();
    const run = await reconcileDay(client, orgId, { date, reportingCurrency: currency });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_reconciliation_run", entityId: run.id, action: "reconciliation_run", details: { date, currency, status: run.status }, traceId });
    return { status: 303, redirect: "/admin/ai/truth" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "truth", err.message);
  }
}

async function aiIncidentsRunRoute(client, orgId, { memberId, traceId }) {
  try {
    const results = await runAllProbes(client, orgId, {});
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_probe", entityId: null, action: "probes_run", details: { passed: results.filter((r) => r.status === "pass").length, failed: results.filter((r) => r.status === "fail").length }, traceId });
    return { status: 303, redirect: "/admin/ai/incidents" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "incidents", err.message);
  }
}

async function aiIncidentRecoverRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const incidentId = form.get("incident_id");
    const action = form.get("action") ?? "";
    const recovery = await attemptRecovery(client, orgId, incidentId, { action });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_recovery", entityId: recovery.id, action: "recovery_attempted", details: { incident_id: incidentId, recovery_action: action, status: recovery.status }, traceId });
    return { status: 303, redirect: "/admin/ai/incidents" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "incidents", err.message);
  }
}

async function aiIncidentIgnoreRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const incidentId = form.get("incident_id");
    await transitionIncident(client, orgId, incidentId, "ignored");
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_incident", entityId: incidentId, action: "incident_ignored", details: {}, traceId });
    return { status: 303, redirect: "/admin/ai/incidents" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "incidents", err.message);
  }
}

async function aiEvaluationRecordActualRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const predictionId = form.get("prediction_id");
    const valueRaw = (form.get("actual_value") ?? "").trim();
    const direction = (form.get("actual_direction") ?? "").trim();
    const outcome = (form.get("actual_outcome") ?? "").trim();
    let actual = null;
    if (valueRaw !== "") {
      const n = Number(valueRaw);
      if (!Number.isInteger(n)) throw new Error("actual value must be a whole number (minor units)");
      actual = { value: n, unit: "minor" };
    } else if (direction !== "") {
      actual = { direction };
    } else if (outcome !== "") {
      actual = { outcome };
    } else {
      throw new Error("give an actual value, a direction, or an outcome");
    }
    const prediction = await recordActual(client, orgId, predictionId, { actual, note: form.get("note") || null });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_prediction", entityId: prediction.id, action: "prediction_resolved", details: { rule: prediction.rule, hit: prediction.accuracy?.hit ?? null }, traceId });
    return { status: 303, redirect: "/admin/ai/evaluations" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "evaluations", err.message);
  }
}

async function aiEvaluationEvaluateRoute(client, orgId, { memberId, traceId }) {
  try {
    const result = await evaluateRuleWeights(client, orgId, { windowDays: 30 });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_rule_weight", entityId: null, action: "rule_weights_evaluated", details: { evaluated: result.evaluated.length, skipped: result.skipped.length }, traceId });
    return { status: 303, redirect: "/admin/ai/evaluations" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "evaluations", err.message);
  }
}

async function aiEvaluationExpireRoute(client, orgId, { memberId, traceId }) {
  try {
    const result = await expirePredictions(client, orgId, {});
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_prediction", entityId: null, action: "predictions_expired", details: { expired: result.expired }, traceId });
    return { status: 303, redirect: "/admin/ai/evaluations" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "evaluations", err.message);
  }
}

async function aiSimulationRunRoute(client, orgId, { form, memberId, traceId }) {
  const num = (key) => {
    const raw = (form.get(key) ?? "").trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isInteger(n) ? n : NaN;
  };
  try {
    const priceMinor = num("price_minor");
    const landedCostMinor = num("landed_cost_minor");
    if (!Number.isInteger(priceMinor) || !Number.isInteger(landedCostMinor)) throw new Error("price and landed cost must be whole numbers (minor units)");
    const pspFeeMinor = num("psp_fee_minor");
    const expectedUnits = num("expected_units");
    const adSpendMinor = num("ad_spend_minor");
    if (Number.isNaN(pspFeeMinor) || Number.isNaN(expectedUnits) || Number.isNaN(adSpendMinor)) throw new Error("optional numbers must be whole numbers when given");
    const sim = await runSimulation(client, orgId, {
      kind: "launch",
      name: form.get("name") ?? "",
      storeId: form.get("store_id") || null,
      inputs: { priceMinor, landedCostMinor, pspFeeMinor, expectedUnits, adSpendMinor },
    });
    let predictionError = null;
    try {
      await recordTwinPrediction(client, orgId, sim);
    } catch (err) {
      predictionError = err.message;
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_simulation", entityId: sim.id, action: "simulation_run", details: { name: sim.name, kind: sim.kind, verdict: sim.outputs?.verdict, prediction_error: predictionError }, traceId });
    return { status: 303, redirect: `/admin/ai/simulations/${sim.id}` };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "simulations", err.message);
  }
}

async function aiBudgetBurnRoute(client, orgId, { memberId, traceId }) {
  try {
    const to = new Date();
    const from = new Date(Date.now() - 30 * 86400e3);
    await checkBudgetBurn(client, orgId, { from: from.toISOString(), to: to.toISOString(), currency: "USD" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_budget_check", entityId: null, action: "budget_burn_checked", details: {}, traceId });
    return { status: 303, redirect: "/admin/ai/settings" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "settings", err.message);
  }
}

async function aiCashFlowRoute(client, orgId, { memberId, traceId }) {
  try {
    const to = new Date();
    const from = new Date(Date.now() - 30 * 86400e3);
    await getCashFlow(client, orgId, { from: from.toISOString(), to: to.toISOString(), currency: "USD" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_cashflow_snapshot", entityId: null, action: "cashflow_snapshot_taken", details: {}, traceId });
    return { status: 303, redirect: "/admin/ai/finance" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "finance", err.message);
  }
}

async function aiExperimentDetailPage(client, orgId, experimentId, error = null) {
  const orgName = await getOrgName(client, orgId);
  let experiment;
  try {
    experiment = await getExperiment(client, orgId, experimentId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This experiment does not exist in your org.</p>" }) };
  }
  const result = experiment.result;
  const body = `${aiNav("experiments")}
<h1>${escapeHtml(experiment.name)}</h1>
<p>${escapeHtml(experiment.hypothesis)}</p>
<p>Status: <strong>${experiment.status}</strong> · metric: ${experiment.metric} · traffic to B: ${experiment.traffic_split_b}%</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${table(["Variant", "Visitors", "Conversions", "Rate"], ["a", "b"].map((v) => {
  const o = experiment.outcomes.find((x) => x.variant === v) ?? { visitors: 0, conversions: 0 };
  return [v.toUpperCase(), o.visitors, o.conversions, o.visitors === 0 ? "—" : (o.conversions / o.visitors).toFixed(4)];
}))}
${result ? `<h2>Result</h2><p>${escapeHtml(result.note)}</p><p>Winner: <strong>${result.winner ?? "none named"}</strong> · A rate ${result.variantA.rate.toFixed(4)} on ${result.variantA.visitors} visitors · B rate ${result.variantB.rate.toFixed(4)} on ${result.variantB.visitors} visitors.</p>` : "<p>No result yet — conclude the experiment to compute one from the observed outcomes.</p>"}
${experiment.status === "draft" ? `<form method="post" action="/admin/ai/experiments/${experiment.id}/start"><button type="submit">Start experiment</button></form>` : ""}
${experiment.status === "running" ? `<form method="post" action="/admin/ai/experiments/${experiment.id}/outcome">
<label>Variant <select name="variant"><option value="a">A</option><option value="b">B</option></select></label>
<label>Visitors <input name="visitors" value="0"></label>
<label>Conversions <input name="conversions" value="0"></label>
<label>Revenue (minor) <input name="revenue_minor" value="0"></label>
<button type="submit">Record outcome</button>
</form>
<form method="post" action="/admin/ai/experiments/${experiment.id}/conclude"><button type="submit">Conclude experiment</button></form>` : ""}
${experiment.status === "running" ? `<form method="post" action="/admin/ai/experiments/${experiment.id}/cancel"><button type="submit">Cancel experiment</button></form>` : ""}
<p><a href="/admin/ai/experiments">Back to experiments</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: experiment.name, body }) };
}

async function aiRadarRunRoute(client, orgId, { memberId, traceId }) {
  const q = { from: new Date(Date.now() - 30 * 86400e3).toISOString(), to: new Date().toISOString() };
  const result = await scanOpportunities(client, orgId, { ...q, currency: "USD" });
  await writeAdminAudit(client, { orgId, memberId, entityType: "ai_opportunity", entityId: null, action: "radar_scan_run", details: { created: result.created.length, skipped: result.skipped.length }, traceId });
  return { status: 303, redirect: "/admin/ai/opportunities" };
}

async function aiRiskRunRoute(client, orgId, { memberId, traceId }) {
  const q = { from: new Date(Date.now() - 30 * 86400e3).toISOString(), to: new Date().toISOString() };
  const assessment = await assessRisk(client, orgId, { ...q, currency: "USD" });
  const fired = await fireRiskAlerts(client, orgId, assessment);
  await writeAdminAudit(client, { orgId, memberId, entityType: "ai_alert", entityId: null, action: "risk_assessment_run", details: { overall: assessment.overall, level: assessment.level, alertsOpened: fired.opened.length }, traceId });
  return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "finance", null);
}

async function aiMemoryCreateRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const facts = JSON.parse(form.get("facts") || "{}");
    const memory = await recordMemory(client, orgId, {
      kind: form.get("kind") ?? "fact",
      title: form.get("title") ?? "",
      facts,
      source: form.get("source") ?? "",
      confidence: Number(form.get("confidence") ?? 50),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_memory", entityId: memory.id, action: "memory_recorded", details: { title: memory.title }, traceId });
    return { status: 303, redirect: "/admin/ai/memory" };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "memory", err.message);
  }
}

async function aiExperimentCreateRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const experiment = await createExperiment(client, orgId, {
      name: form.get("name") ?? "",
      hypothesis: form.get("hypothesis") ?? "",
      variantA: JSON.parse(form.get("variant_a") || "{}"),
      variantB: JSON.parse(form.get("variant_b") || "{}"),
      trafficSplitB: Number(form.get("traffic_split_b") ?? 50),
      metric: form.get("metric") ?? "conversion",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_experiment", entityId: experiment.id, action: "experiment_created", details: { name: experiment.name }, traceId });
    return { status: 303, redirect: `/admin/ai/experiments/${experiment.id}` };
  } catch (err) {
    return aiSectionPage(client, orgId, { searchParams: new URLSearchParams() }, "experiments", err.message);
  }
}

async function aiExperimentActionRoute(client, orgId, { form, memberId, traceId, experimentId, action }) {
  try {
    if (action === "start") await transitionExperiment(client, orgId, experimentId, "running");
    else if (action === "cancel") await transitionExperiment(client, orgId, experimentId, "cancelled");
    else if (action === "conclude") await concludeExperiment(client, orgId, experimentId);
    else if (action === "outcome") {
      await recordOutcome(client, orgId, experimentId, {
        variant: form.get("variant") ?? "a",
        visitors: Number(form.get("visitors") ?? 0),
        conversions: Number(form.get("conversions") ?? 0),
        revenueMinor: Number(form.get("revenue_minor") ?? 0),
      });
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_experiment", entityId: experimentId, action: `experiment_${action}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/ai/experiments/${experimentId}` };
  } catch (err) {
    return aiExperimentDetailPage(client, orgId, experimentId, err.message);
  }
}

async function aiCommandCenterPage(client, orgId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const center = await getCommandCenter(client, orgId);
  const policy = await getActivePolicy(client, orgId);
  const opportunities = await listOpportunities(client, orgId);
  const pending = await listPendingApprovals(client, orgId);
  const alerts = await listOpenAlerts(client, orgId);
  const body = `
${error ? `<p><strong>Not shown:</strong> ${escapeHtml(error)}</p>` : ""}
<p class="muted">One orchestration engine, not 20 services. Authority mode: <strong>${escapeHtml(policy?.authority_mode ?? "not set — set a policy before any plan runs")}</strong>. Launch mode is Supervised Autonomy: low-risk steps run automatically, money steps need your yes. Never full unlimited access.</p>
${aiNav("command-center")}
<p><a href="/admin/ai/policies">Authority &amp; limits</a></p>
<h2>Agents</h2>
<p>${center.agents.active} active of ${center.agents.total} departments</p>
<h2>Money (latest snapshot)</h2>
${center.latestSnapshot ? `<p>Revenue ${escapeHtml(center.latestSnapshot.currency)} ${(center.latestSnapshot.revenue_minor / 100).toFixed(2)} · Orders paid ${center.latestSnapshot.orders_paid} · Realized margin ${escapeHtml(center.latestSnapshot.currency)} ${(center.latestSnapshot.realized_margin_minor / 100).toFixed(2)} · Refund rate ${(Number(center.latestSnapshot.refund_rate) * 100).toFixed(1)}% · ${escapeHtml(center.latestSnapshot.period_start.slice(0, 10))} → ${escapeHtml(center.latestSnapshot.period_end.slice(0, 10))}</p>` : "<p>No snapshot yet — take one from a period you choose.</p>"}
<h2>Approvals waiting on you</h2>
${pending.length === 0 ? "<p>None.</p>" : table(
  ["Action", "Risk", "Summary", ""],
  pending.map((a) => [
    escapeHtml(a.action),
    escapeHtml(a.risk),
    escapeHtml(a.summary),
    `<a href="/admin/ai/approvals/${a.id}">Decide</a>`,
  ]),
)}
<h2>Open alerts</h2>
${alerts.length === 0 ? "<p>None.</p>" : table(
  ["Trigger", "Severity", "Message", ""],
  alerts.map((a) => [
    escapeHtml(a.trigger),
    escapeHtml(a.severity),
    escapeHtml(a.message),
    `<a href="/admin/ai/alerts/${a.id}">Resolve</a>`,
  ]),
)}
<h2>Opportunities</h2>
${opportunities.length === 0 ? "<p>None yet.</p>" : table(
  ["Title", "Source", "Status", ""],
  opportunities.map((o) => [
    escapeHtml(o.title),
    escapeHtml(o.source),
    escapeHtml(o.status),
    `<a href="/admin/ai/opportunities/${o.id}">Open</a>`,
  ]),
)}
<h2>Recent executions</h2>
${center.recentExecutions.length === 0 ? "<p>None yet.</p>" : table(
  ["Step", "State", "When"],
  center.recentExecutions.map((e) => [
    escapeHtml(e.step_kind),
    escapeHtml(e.state),
    escapeHtml(e.created_at.toISOString().slice(0, 19).replace("T", " ")),
  ]),
)}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "AI Business Manager", body }) };
}

async function aiPoliciesPage(client, orgId, url, error = null, saved = false) {
  const orgName = await getOrgName(client, orgId);
  const policy = await getActivePolicy(client, orgId);
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${saved ? "<p>Policy saved.</p>" : ""}
<p class="muted">Observe Only = analysis only, nothing changes. Supervised Autonomy = low-risk steps run automatically, money steps need your yes. Bounded Autonomy = money steps run inside these limits; anything outside goes to approval. Never full unlimited access.</p>
<form method="post" action="/admin/ai/policies">
  <label>Authority mode
    <select name="authority_mode">
      ${["observe_only", "supervised_autonomy", "bounded_autonomy"].map((m) => `<option value="${m}"${policy?.authorityMode === m ? " selected" : ""}>${m}</option>`).join("")}
    </select>
  </label>
  <label>Margin floor (bps) <input name="margin_floor_bps" value="${policy?.marginFloorBps ?? 1000}"></label>
  <label>Daily ad budget (minor) <input name="daily_ad_budget_minor" value="${policy?.dailyAdBudgetMinor ?? 0}"></label>
  <label>Price change min (bps) <input name="price_min_bps" value="${policy?.priceMinBps ?? 0}"></label>
  <label>Price change max (bps) <input name="price_max_bps" value="${policy?.priceMaxBps ?? 20000}"></label>
  <label>Approved suppliers (comma-separated supplier ids) <input name="approved_suppliers" value="${escapeHtml((policy?.approvedSuppliers ?? []).join(", "))}"></label>
  <label>Allowed regions (comma-separated country codes) <input name="allowed_regions" value="${escapeHtml((policy?.allowedRegions ?? []).join(", "))}"></label>
  <button type="submit">Save policy</button>
</form>
<h2>Budget burn</h2>
<p>The policy's daily ad budget against what was actually spent, over the last 30 days. Every check is recorded.</p>
<form method="post" action="/admin/ai/budget/check"><button type="submit">Check the burn now</button></form>
${table(["Period", "Daily budget", "Spent", "Exceeded"], (await listBudgetChecks(client, orgId, {})).map((c) => [`${new Date(c.period_start).toLocaleDateString()} – ${new Date(c.period_end).toLocaleDateString()}`, String(c.daily_budget_minor), String(c.spent_minor), c.exceeded ? "yes" : "no"]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Authority & limits", body }) };
}

async function aiOpportunityPage(client, orgId, opportunityId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [opp] } = await client.query("SELECT * FROM ai_opportunities WHERE id = $1", [opportunityId]);
  if (!opp) return { status: 404, html: renderAdminPage({ orgName, title: "Opportunity not found", body: "<p>No such opportunity.</p>" }) };
  const { rows: plans } = await client.query("SELECT id, status, created_at FROM ai_action_plans WHERE opportunity_id = $1 ORDER BY created_at DESC", [opportunityId]);
  const body = `
${error ? `<p><strong>Not done:</strong> ${escapeHtml(error)}</p>` : ""}
<h2>${escapeHtml(opp.title)}</h2>
<p>Source ${escapeHtml(opp.source)} · Status ${escapeHtml(opp.status)}</p>
<p>Scores: ${escapeHtml(JSON.stringify(opp.scores))}</p>
<h2>Plans</h2>
${plans.length === 0 ? "<p>No plans yet.</p>" : table(
  ["Plan", "Status", ""],
  plans.map((p) => [
    escapeHtml(p.id.slice(0, 8)),
    escapeHtml(p.status),
    `<a href="/admin/ai/plans/${p.id}">Open</a>`,
  ]),
)}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: opp.title, body }) };
}

async function aiPlanPage(client, orgId, planId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [plan] } = await client.query("SELECT * FROM ai_action_plans WHERE id = $1", [planId]);
  if (!plan) return { status: 404, html: renderAdminPage({ orgName, title: "Plan not found", body: "<p>No such plan.</p>" }) };
  const { rows: executions } = await client.query("SELECT step_index, step_kind, state, error, created_at FROM ai_executions WHERE plan_id = $1 ORDER BY step_index", [planId]);
  const body = `
${error ? `<p><strong>Not done:</strong> ${escapeHtml(error)}</p>` : ""}
<h2>Plan ${escapeHtml(plan.id.slice(0, 8))} — ${escapeHtml(plan.status)}</h2>
<p>Steps: ${escapeHtml(JSON.stringify(plan.steps))}</p>
${plan.status === "draft" ? `<form method="post" action="/admin/ai/plans/${plan.id}/approve"><button type="submit">Approve plan</button></form>` : ""}
${plan.status === "approved" ? `<form method="post" action="/admin/ai/plans/${plan.id}/run"><button type="submit">Run plan</button></form>` : ""}
<h2>Executions</h2>
${executions.length === 0 ? "<p>None yet.</p>" : table(
  ["#", "Step", "State", "Error"],
  executions.map((e) => [
    String(e.step_index),
    escapeHtml(e.step_kind),
    escapeHtml(e.state),
    escapeHtml(e.error ?? ""),
  ]),
)}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Action plan", body }) };
}

async function aiApprovalPage(client, orgId, approvalId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [approval] } = await client.query("SELECT * FROM ai_approvals WHERE id = $1", [approvalId]);
  if (!approval) return { status: 404, html: renderAdminPage({ orgName, title: "Approval not found", body: "<p>No such approval.</p>" }) };
  const body = `
${error ? `<p><strong>Not done:</strong> ${escapeHtml(error)}</p>` : ""}
<h2>Approval — ${escapeHtml(approval.action)}</h2>
<p>Risk ${escapeHtml(approval.risk)} · Status ${escapeHtml(approval.status)}</p>
<p>${escapeHtml(approval.summary)}</p>
${approval.status === "pending" ? `
<form method="post" action="/admin/ai/approvals/${approval.id}/decide"><input type="hidden" name="decision" value="approved"><button type="submit">Approve</button></form>
<form method="post" action="/admin/ai/approvals/${approval.id}/decide"><input type="hidden" name="decision" value="rejected"><button type="submit">Reject</button></form>
` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Approval", body }) };
}

async function aiAlertPage(client, orgId, alertId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [alert] } = await client.query("SELECT * FROM ai_alerts WHERE id = $1", [alertId]);
  if (!alert) return { status: 404, html: renderAdminPage({ orgName, title: "Alert not found", body: "<p>No such alert.</p>" }) };
  const body = `
${error ? `<p><strong>Not done:</strong> ${escapeHtml(error)}</p>` : ""}
<h2>Alert — ${escapeHtml(alert.trigger)}</h2>
<p>Severity ${escapeHtml(alert.severity)} · Status ${escapeHtml(alert.status)}</p>
<p>${escapeHtml(alert.message)}</p>
${alert.status === "open" ? `<form method="post" action="/admin/ai/alerts/${alert.id}/acknowledge"><button type="submit">Acknowledge</button></form>` : ""}
${alert.status !== "resolved" ? `<form method="post" action="/admin/ai/alerts/${alert.id}/resolve"><button type="submit">Resolve</button></form>` : ""}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Alert", body }) };
}

async function customersPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND o.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT c.name, c.email,
            (SELECT COUNT(*)::int FROM merchant_orders o WHERE o.customer_id = c.id${where}) AS orders
       FROM customers c ORDER BY c.email LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Customer", "Email", "Orders"],
  rows.map((c) => [escapeHtml(c.name ?? "—"), escapeHtml(c.email), String(c.orders)]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Customers", body }) };
}

async function d2cPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND r.store_id = $${args.length}`;
  }
  const { rows: recs } = await client.query(
    `SELECT r.*, sp.name AS source_name, rp.name AS recommended_name FROM d2c_recommendations r
       JOIN products sp ON sp.id = r.source_product_id JOIN products rp ON rp.id = r.recommended_product_id
      WHERE 1 = 1${where} ORDER BY r.score DESC LIMIT 100`,
    args,
  );
  const { rows: bundles } = await client.query(
    `SELECT * FROM d2c_bundles WHERE 1 = 1${where.replaceAll("r.store_id", "store_id")} ORDER BY created_at DESC LIMIT 100`,
    args,
  );
  const { rows: subs } = await client.query(
    `SELECT s.*, c.email AS customer_email, v.sku AS variant_sku FROM d2c_subscriptions s
       JOIN customers c ON c.id = s.customer_id JOIN product_variants v ON v.id = s.variant_id
      WHERE 1 = 1${where.replaceAll("r.store_id", "s.store_id")} ORDER BY s.next_charge_date LIMIT 100`,
    args,
  );
  const { rows: rules } = await client.query(
    `SELECT pr.*, v.sku AS variant_sku FROM d2c_price_rules pr JOIN product_variants v ON v.id = pr.variant_id
      WHERE 1 = 1${where.replaceAll("r.store_id", "pr.store_id")} ORDER BY pr.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: experiments } = await client.query(
    `SELECT id, name, metric, status, result FROM ai_experiments WHERE variant_a::text LIKE '%"d2cKind"%' ORDER BY created_at DESC LIMIT 20`,
  );
  const body = `${storeFilter(stores, storeId)}
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<p>Recommendations come from real orders, bundles are proposed from co-occurrence and priced by the bundle_price engine, subscriptions charge on schedule through the test PSP, and price rules change prices only inside the margin floor — every automatic change is logged.</p>
<h2>Recommendations</h2>
<form method="post" action="/admin/d2c/recommendations/compute"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Compute from orders</button></form>
${table(["Source", "Recommended", "Kind", "Score", "Orders together", "Contribution", "Status", ""], recs.map((r) => [escapeHtml(r.source_name), escapeHtml(r.recommended_name), escapeHtml(r.kind), String(r.score), String(r.orders_together), r.contribution_minor === null ? "unknown" : String(r.contribution_minor), escapeHtml(r.status), r.status === "draft" ? `<form method="post" action="/admin/d2c/recommendations/${r.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : r.status === "active" ? `<form method="post" action="/admin/d2c/recommendations/${r.id}/pause" style="display:inline"><button type="submit">Pause</button></form>` : `<form method="post" action="/admin/d2c/recommendations/${r.id}/activate" style="display:inline"><button type="submit">Activate</button></form>`]))}
<h2>Bundles</h2>
<form method="post" action="/admin/d2c/bundles/propose"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Propose bundles</button></form>
${table(["Bundle", "Set price", "Status", "Promotion", ""], bundles.map((b) => [escapeHtml(b.name), String(b.set_price_minor), escapeHtml(b.status), b.promotion_id ? escapeHtml(b.promotion_id.slice(0, 8)) : "—", b.status === "draft" ? `<form method="post" action="/admin/d2c/bundles/${b.id}/submit" style="display:inline"><button type="submit">Submit for approval</button></form>` : b.status === "pending_approval" ? `<form method="post" action="/admin/d2c/bundles/${b.id}/approve" style="display:inline"><button type="submit">Approve (creates promotion)</button></form> <form method="post" action="/admin/d2c/bundles/${b.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : ""]))}
<h2>Subscriptions</h2>
<form method="post" action="/admin/d2c/subscriptions/run"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Run due charges (test PSP)</button></form>
${table(["Customer", "Variant", "Interval", "Discount", "Next charge", "Status", ""], subs.map((s) => [escapeHtml(s.customer_email), escapeHtml(s.variant_sku), escapeHtml(s.interval), `${s.discount_bps} bps`, escapeHtml(String(s.next_charge_date).slice(0, 10)), escapeHtml(s.status), s.status === "active" ? `<form method="post" action="/admin/d2c/subscriptions/${s.id}/pause" style="display:inline"><button type="submit">Pause</button></form> <form method="post" action="/admin/d2c/subscriptions/${s.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : s.status === "paused" ? `<form method="post" action="/admin/d2c/subscriptions/${s.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : ""]))}
<h2>Price rules</h2>
<form method="post" action="/admin/d2c/price-rules"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Kind <select name="kind"><option value="overstock">overstock (clearance)</option><option value="low_stock">low stock (restore base price)</option></select></label> <label>Threshold qty <input name="threshold_quantity" type="number" min="0" value="50"></label> <label>Clearance discount (bps) <input name="discount_bps" type="number" min="0" max="10000" value="2000"></label> <button type="submit">Create rule</button></form>
<form method="post" action="/admin/d2c/price-rules/apply"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Apply rules now</button></form>
${table(["Variant", "Kind", "Threshold", "Discount", "Base price", "Status", ""], rules.map((r) => [escapeHtml(r.variant_sku), escapeHtml(r.kind), String(r.threshold_quantity), `${r.discount_bps} bps`, String(r.base_price_minor), escapeHtml(r.status), r.status === "active" ? `<form method="post" action="/admin/d2c/price-rules/${r.id}/freeze" style="display:inline"><button type="submit">Freeze</button></form>` : `<form method="post" action="/admin/d2c/price-rules/${r.id}/unfreeze" style="display:inline"><button type="submit">Unfreeze</button></form>`]))}
<h2>D2C experiments</h2>
<form method="post" action="/admin/d2c/experiments"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Name <input name="name" required></label> <label>Hypothesis <input name="hypothesis" required></label> <label>Kind <select name="kind"><option value="price">price</option><option value="bundle">bundle</option><option value="creative">creative</option></select></label> <label>Variant A price (minor) <input name="variant_a_price" type="number" min="0"></label> <label>Variant B price (minor) <input name="variant_b_price" type="number" min="0"></label> <button type="submit">Create experiment</button></form>
${table(["Name", "Metric", "Status", "Winner"], experiments.map((e) => [escapeHtml(e.name), escapeHtml(e.metric), escapeHtml(e.status), e.result?.winner ?? "—"]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "D2C", body }) };
}

async function d2cErrorPage(client, orgId, url, err) {
  return d2cPage(client, orgId, url, err.message);
}

async function computeRecommendationsRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const created = await computeRecommendations(client, orgId, storeId, { minOrdersTogether: 2 });
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_recommendations", entityId: storeId, action: "d2c_recommendations_computed", details: { storeId, created: created.length }, traceId });
    return { status: 303, redirect: `/admin/d2c?store=${storeId}` };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function recommendationActionRoute(client, orgId, { recommendationId, action, memberId, traceId }) {
  try {
    const fn = { activate: activateRecommendation, pause: pauseRecommendation }[action];
    const rec = await fn(client, orgId, recommendationId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_recommendation", entityId: rec.id, action: `d2c_recommendation_${action}d`, details: { status: rec.status }, traceId });
    return { status: 303, redirect: "/admin/d2c" };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function proposeBundlesRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const proposed = await proposeBundles(client, orgId, storeId, { minOrdersTogether: 2 });
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_bundles", entityId: storeId, action: "d2c_bundles_proposed", details: { storeId, proposed: proposed.length }, traceId });
    return { status: 303, redirect: `/admin/d2c?store=${storeId}` };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function bundleActionRoute(client, orgId, { bundleId, action, memberId, traceId }) {
  try {
    const fn = { submit: submitBundleForApproval, approve: approveBundle, reject: rejectBundle }[action];
    const bundle = await fn(client, orgId, bundleId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_bundle", entityId: bundle.id, action: `d2c_bundle_${action}d`, details: { status: bundle.status, promotionId: bundle.promotion_id ?? null }, traceId });
    return { status: 303, redirect: "/admin/d2c" };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function runSubscriptionChargesRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const provider = createTestProvider({ webhookSecret: process.env.PSP_TEST_WEBHOOK_SECRET ?? "d2c-admin-secret" });
    const results = await runSubscriptionCharges(client, orgId, { provider });
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_subscriptions", entityId: form.get("store_id") ?? "", action: "d2c_subscription_charges_run", details: { charged: results.filter((r) => r.status === "charged").length, failed: results.filter((r) => r.status === "failed").length, skipped: results.filter((r) => r.status === "skipped").length }, traceId });
    return { status: 303, redirect: "/admin/d2c" };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function subscriptionActionRoute(client, orgId, { subscriptionId, action, memberId, traceId }) {
  try {
    const fn = { pause: pauseSubscription, cancel: cancelSubscription }[action];
    const sub = await fn(client, orgId, subscriptionId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_subscription", entityId: sub.id, action: `d2c_subscription_${action}d`, details: { status: sub.status }, traceId });
    return { status: 303, redirect: "/admin/d2c" };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createPriceRuleRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const sku = form.get("variant_sku") ?? "";
    const { rows: [variant] } = await client.query(
      "SELECT v.id FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.sku = $1 AND p.store_id = $2",
      [sku, storeId],
    );
    if (!variant) throw new Error(`no variant with SKU ${sku} in this store`);
    const rule = await createPriceRule(client, orgId, storeId, variant.id, { kind: form.get("kind") ?? "overstock", thresholdQuantity: Number(form.get("threshold_quantity") ?? 0), discountBps: Number(form.get("discount_bps") ?? 0) });
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_price_rule", entityId: rule.id, action: "d2c_price_rule_created", details: { kind: rule.kind, variantId: rule.variant_id }, traceId });
    return { status: 303, redirect: `/admin/d2c?store=${storeId}` };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function priceRuleActionRoute(client, orgId, { ruleId, action, memberId, traceId }) {
  try {
    const fn = { freeze: freezePriceRule, unfreeze: unfreezePriceRule }[action];
    const rule = await fn(client, orgId, ruleId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_price_rule", entityId: rule.id, action: `d2c_price_rule_${action}d`, details: { status: rule.status }, traceId });
    return { status: 303, redirect: "/admin/d2c" };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function vendorsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND v.store_id = $${args.length}`;
  }
  const { rows: vendors } = await client.query(
    `SELECT v.*, s.name AS store_name FROM mv_vendors v JOIN stores s ON s.id = v.store_id
      WHERE 1 = 1${where} ORDER BY v.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: offers } = await client.query(
    `SELECT o.*, v.name AS vendor_name, pv.sku AS variant_sku FROM mv_vendor_offers o
       JOIN mv_vendors v ON v.id = o.vendor_id JOIN product_variants pv ON pv.id = o.variant_id
      WHERE 1 = 1${where.replaceAll("v.store_id", "v.store_id")} ORDER BY o.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: commissions } = await client.query(
    `SELECT c.*, v.name AS vendor_name, o.order_number FROM mv_vendor_commissions c
       JOIN mv_vendors v ON v.id = c.vendor_id JOIN merchant_orders o ON o.id = c.order_id
      WHERE 1 = 1${where.replaceAll("v.store_id", "v.store_id")} ORDER BY c.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: resellers } = await client.query(
    `SELECT r.*, s.name AS store_name FROM mv_resellers r JOIN stores s ON s.id = r.store_id
      WHERE 1 = 1${where.replaceAll("v.store_id", "r.store_id")} ORDER BY r.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: affiliates } = await client.query(
    `SELECT a.*, s.name AS store_name FROM mv_affiliates a JOIN stores s ON s.id = a.store_id
      WHERE 1 = 1${where.replaceAll("v.store_id", "a.store_id")} ORDER BY a.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: gifts } = await client.query(
    `SELECT g.*, c.name AS company_name FROM mv_gift_orders g JOIN b2b_companies c ON c.id = g.company_id
      WHERE 1 = 1${where.replaceAll("v.store_id", "g.store_id")} ORDER BY g.created_at DESC LIMIT 100`,
    args,
  );
  const { rows: batches } = await client.query("SELECT id, batch_id FROM settlement_batches ORDER BY created_at DESC LIMIT 20");
  const { rows: channels } = await client.query(
    `SELECT ch.*, o.order_number FROM mv_order_channels ch JOIN merchant_orders o ON o.id = ch.order_id
      ORDER BY ch.created_at DESC LIMIT 50`,
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Multi-vendor, resellers, affiliates, gifting, omnichannel</h1>
<p>A vendor sells <em>on</em> the store (a supplier sells <em>to</em> the platform). A vendor's active offer is the listing — its price becomes the variant's storefront price — and an order's lines split per vendor, with the commission from the realised margin on that vendor's lines only. A reseller buys stock to resell at reseller prices within MOQ. An affiliate brings a customer: first-touch by link, recorded at order time. A gift order is one bulk order for a company, one fulfilment per recipient, one invoice. A POS order is entered by the owner and reserves shared stock.</p>
<p><a href="/admin/bi/supplier-risk">Supplier Risk</a> — riskiest suppliers first, with on-time, defect, refund, concentration and cost-drift factors.</p>
<form method="get" action="/admin/vendors"><label>Store <select name="store"><option value="">All stores</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Vendors</h2>
<form method="post" action="/admin/vendors"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Name <input name="name" required></label> <label>Email <input name="email" required></label> <label>Commission (bps) <input name="commission_bps" type="number" min="0" max="10000" value="1000"></label> <label>Payout ref (vault://) <input name="payout_ref"></label> <button type="submit">Create vendor</button></form>
${table(["Vendor", "Store", "Email", "Commission", "Status", ""], vendors.map((v) => [escapeHtml(v.name), escapeHtml(v.store_name), escapeHtml(v.email), `${v.commission_bps} bps`, escapeHtml(v.status), v.status === "pending" ? `<form method="post" action="/admin/vendors/${v.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/vendors/${v.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : v.status === "active" ? `<form method="post" action="/admin/vendors/${v.id}/suspend" style="display:inline"><button type="submit">Suspend</button></form>` : v.status === "suspended" ? `<form method="post" action="/admin/vendors/${v.id}/approve" style="display:inline"><button type="submit">Reactivate</button></form>` : ""]))}
<h2>Vendor offers</h2>
<form method="post" action="/admin/vendors/offers"><label>Vendor <select name="vendor_id">${vendors.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join("")}</select></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Cost (minor) <input name="cost_minor" type="number" min="0" required></label> <label>Price (minor) <input name="price_minor" type="number" min="1" required></label> <button type="submit">Create offer</button></form>
${table(["Vendor", "Variant", "Cost", "Price", "Status", ""], offers.map((o) => [escapeHtml(o.vendor_name), escapeHtml(o.variant_sku), String(o.cost_minor), String(o.price_minor), escapeHtml(o.status), o.status === "draft" ? `<form method="post" action="/admin/vendors/offers/${o.id}/activate" style="display:inline"><button type="submit">Activate (sets the storefront price)</button></form>` : o.status === "active" ? `<form method="post" action="/admin/vendors/offers/${o.id}/pause" style="display:inline"><button type="submit">Pause</button></form>` : o.status === "paused" ? `<form method="post" action="/admin/vendors/offers/${o.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : ""]))}
<h2>Vendor commissions</h2>
<form method="post" action="/admin/vendors/commissions/compute"><label>Order number <input name="order_number" required></label> <button type="submit">Compute realised commissions</button></form>
${table(["Vendor", "Order", "Revenue", "Cost", "Realised margin", "Commission", "Settlement", "Status", ""], commissions.map((c) => [escapeHtml(c.vendor_name), escapeHtml(c.order_number), String(c.revenue_minor), String(c.cost_minor), c.margin_minor === null ? "unknown" : String(c.margin_minor), c.commission_minor === null ? "unknown" : String(c.commission_minor), c.settlement_batch_id ? "reconciled" : "—", escapeHtml(c.status), c.status === "pending" && c.commission_minor !== null ? `<form method="post" action="/admin/vendors/commissions/${c.id}/pay" style="display:inline"><button type="submit">Mark paid</button></form>` : ""]))}
<form method="post" action="/admin/vendors/commissions/reconcile"><label>Commission <select name="commission_id">${commissions.filter((c) => !c.settlement_batch_id).map((c) => `<option value="${c.id}">${escapeHtml(c.vendor_name)} — ${escapeHtml(c.order_number)}</option>`).join("")}</select></label> <label>Settlement batch <select name="settlement_batch_id">${batches.map((b) => `<option value="${b.id}">${escapeHtml(b.batch_id)}</option>`).join("")}</select></label> <button type="submit">Reconcile against batch</button></form>
<h2>Resellers</h2>
<form method="post" action="/admin/vendors/resellers"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Name <input name="name" required></label> <label>Email <input name="email" required></label> <button type="submit">Create reseller</button></form>
${table(["Reseller", "Store", "Email", "Status", ""], resellers.map((r) => [escapeHtml(r.name), escapeHtml(r.store_name), escapeHtml(r.email), escapeHtml(r.status), r.status === "pending" ? `<form method="post" action="/admin/vendors/resellers/${r.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/vendors/resellers/${r.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : r.status === "active" ? `<form method="post" action="/admin/vendors/resellers/${r.id}/suspend" style="display:inline"><button type="submit">Suspend</button></form>` : ""]))}
<form method="post" action="/admin/vendors/resellers/prices"><label>Reseller <select name="reseller_id">${resellers.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("")}</select></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Price (minor) <input name="price_minor" type="number" min="1" required></label> <label>MOQ <input name="moq" type="number" min="1" value="1"></label> <button type="submit">Set reseller price</button></form>
<form method="post" action="/admin/vendors/resellers/orders"><label>Reseller <select name="reseller_id">${resellers.map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join("")}</select></label> <label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Quantity <input name="quantity" type="number" min="1" value="1"></label> <button type="submit">Place reseller order</button></form>
<h2>Affiliates</h2>
<form method="post" action="/admin/vendors/affiliates"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Name <input name="name" required></label> <label>Email <input name="email" required></label> <label>Code <input name="code" required></label> <label>Commission (bps) <input name="commission_bps" type="number" min="0" max="10000" value="500"></label> <button type="submit">Create affiliate</button></form>
${table(["Affiliate", "Store", "Code", "Commission", "Status", ""], affiliates.map((a) => [escapeHtml(a.name), escapeHtml(a.store_name), escapeHtml(a.code), `${a.commission_bps} bps`, escapeHtml(a.status), a.status === "pending" ? `<form method="post" action="/admin/vendors/affiliates/${a.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/vendors/affiliates/${a.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : a.status === "active" ? `<form method="post" action="/admin/vendors/affiliates/${a.id}/suspend" style="display:inline"><button type="submit">Suspend</button></form>` : ""]))}
<p>Affiliate links are <code>/shop?ref=&lt;code&gt;</code> — the first click for a visitor's session wins, and the order is attributed at order time.</p>
<h2>Corporate gift orders</h2>
<form method="post" action="/admin/vendors/gifts"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Company ID <input name="company_id" required></label> <label>Message <input name="message"></label> <label>Recipient name <input name="recipient_name" required></label> <label>Recipient email <input name="recipient_email" required></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Quantity <input name="quantity" type="number" min="1" value="1"></label> <button type="submit">Create gift order (one recipient; more are added by the API)</button></form>
${table(["Company", "Order", "Invoice", "Status", ""], gifts.map((g) => [escapeHtml(g.company_name), g.order_id ? escapeHtml(g.order_id.slice(0, 8)) : "—", g.invoice_id ? escapeHtml(g.invoice_id.slice(0, 8)) : "—", escapeHtml(g.status), g.status === "draft" ? `<form method="post" action="/admin/vendors/gifts/${g.id}/submit" style="display:inline"><button type="submit">Submit</button></form>` : g.status === "submitted" ? `<form method="post" action="/admin/vendors/gifts/${g.id}/fulfill" style="display:inline"><button type="submit">Fulfil (one bulk order + one invoice)</button></form>` : ""]))}
<h2>POS orders</h2>
<form method="post" action="/admin/vendors/pos"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Quantity <input name="quantity" type="number" min="1" value="1"></label> <button type="submit">Place POS order (reserves shared stock)</button></form>
<h2>Order channels</h2>
${table(["Order", "Channel", "Source"], channels.map((ch) => [escapeHtml(ch.order_number), escapeHtml(ch.channel), escapeHtml(ch.source ?? "—")]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Multi-vendor", body }) };
}

async function findVariantBySku(client, storeId, sku) {
  const { rows: [row] } = await client.query(
    `SELECT v.id, v.currency FROM product_variants v JOIN products p ON p.id = v.product_id
      WHERE p.store_id = $1 AND v.sku = $2 LIMIT 1`,
    [storeId, sku],
  );
  return row ?? null;
}

async function createVendorRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const vendor = await createVendor(client, orgId, {
      storeId: form.get("store_id") ?? "",
      name: form.get("name") ?? "",
      email: form.get("email") ?? "",
      commissionBps: Number(form.get("commission_bps") ?? 1000),
      payoutRef: form.get("payout_ref") || null,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendors", entityId: vendor.id, action: "mv_vendor_created", details: { name: vendor.name }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function vendorActionRoute(client, orgId, { vendorId, action, memberId, traceId }) {
  try {
    const fn = { approve: approveVendor, reject: rejectVendor, suspend: suspendVendor }[action];
    const vendor = await fn(client, orgId, vendorId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendors", entityId: vendor.id, action: `mv_vendor_${action}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createVendorOfferRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const vendorId = form.get("vendor_id") ?? "";
    const { rows: [vendor] } = await client.query("SELECT store_id FROM mv_vendors WHERE id = $1", [vendorId]);
    if (!vendor) throw new Error("no such vendor");
    const variant = await findVariantBySku(client, vendor.store_id, form.get("variant_sku") ?? "");
    if (!variant) throw new Error(`no variant with SKU ${form.get("variant_sku") ?? ""} in the vendor's store`);
    const offer = await createVendorOffer(client, orgId, {
      vendorId,
      variantId: variant.id,
      costMinor: Number(form.get("cost_minor") ?? 0),
      priceMinor: Number(form.get("price_minor") ?? 0),
      currency: variant.currency,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendor_offers", entityId: offer.id, action: "mv_vendor_offer_created", details: { vendorId }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function vendorOfferActionRoute(client, orgId, { offerId, action, memberId, traceId }) {
  try {
    const fn = { activate: activateVendorOffer, pause: pauseVendorOffer, archive: archiveVendorOffer }[action];
    const offer = await fn(client, orgId, offerId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendor_offers", entityId: offer.id, action: `mv_vendor_offer_${action}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function computeVendorCommissionsRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const { rows: [order] } = await client.query(
      "SELECT o.id FROM merchant_orders o WHERE o.order_number = $1",
      [form.get("order_number") ?? ""],
    );
    if (!order) throw new Error(`no order ${form.get("order_number") ?? ""}`);
    const result = await computeVendorCommissions(client, orgId, order.id);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendor_commissions", entityId: order.id, action: "mv_vendor_commissions_computed", details: { computed: result.computed.length, unknown: result.unknown.length }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function vendorCommissionPayRoute(client, orgId, { commissionId, memberId, traceId }) {
  try {
    const row = await recordVendorCommissionPaid(client, orgId, commissionId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendor_commissions", entityId: row.id, action: "mv_vendor_commission_paid", details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function vendorCommissionReconcileRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const row = await reconcileVendorCommission(client, orgId, { commissionId: form.get("commission_id") ?? "", settlementBatchId: form.get("settlement_batch_id") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_vendor_commissions", entityId: row.id, action: "mv_vendor_commission_reconciled", details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createResellerRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const reseller = await createReseller(client, orgId, {
      storeId: form.get("store_id") ?? "",
      name: form.get("name") ?? "",
      email: form.get("email") ?? "",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_resellers", entityId: reseller.id, action: "mv_reseller_created", details: { name: reseller.name }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function resellerActionRoute(client, orgId, { resellerId, action, memberId, traceId }) {
  try {
    const fn = { approve: approveReseller, reject: rejectReseller, suspend: suspendReseller }[action];
    const reseller = await fn(client, orgId, resellerId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_resellers", entityId: reseller.id, action: `mv_reseller_${action}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function setResellerPriceRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const resellerId = form.get("reseller_id") ?? "";
    const { rows: [reseller] } = await client.query("SELECT store_id FROM mv_resellers WHERE id = $1", [resellerId]);
    if (!reseller) throw new Error("no such reseller");
    const variant = await findVariantBySku(client, reseller.store_id, form.get("variant_sku") ?? "");
    if (!variant) throw new Error(`no variant with SKU ${form.get("variant_sku") ?? ""} in the reseller's store`);
    const row = await setResellerPrice(client, orgId, {
      resellerId,
      variantId: variant.id,
      priceMinor: Number(form.get("price_minor") ?? 0),
      moq: Number(form.get("moq") ?? 1),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_reseller_price_lists", entityId: row.id, action: "mv_reseller_price_set", details: { resellerId }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createResellerOrderRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const resellerId = form.get("reseller_id") ?? "";
    const storeId = form.get("store_id") ?? "";
    const variant = await findVariantBySku(client, storeId, form.get("variant_sku") ?? "");
    if (!variant) throw new Error(`no variant with SKU ${form.get("variant_sku") ?? ""} in the store`);
    const order = await createResellerOrder(client, orgId, {
      resellerId,
      storeId,
      lines: [{ variantId: variant.id, quantity: Number(form.get("quantity") ?? 1) }],
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_reseller_orders", entityId: order.orderId, action: "mv_reseller_order_created", details: { resellerId, totalMinor: order.totalMinor }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createAffiliateRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const affiliate = await createAffiliate(client, orgId, {
      storeId: form.get("store_id") ?? "",
      name: form.get("name") ?? "",
      email: form.get("email") ?? "",
      code: form.get("code") ?? "",
      commissionBps: Number(form.get("commission_bps") ?? 500),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_affiliates", entityId: affiliate.id, action: "mv_affiliate_created", details: { code: affiliate.code }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function affiliateActionRoute(client, orgId, { affiliateId, action, memberId, traceId }) {
  try {
    const fn = { approve: approveAffiliate, reject: rejectAffiliate, suspend: suspendAffiliate }[action];
    const affiliate = await fn(client, orgId, affiliateId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_affiliates", entityId: affiliate.id, action: `mv_affiliate_${action}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createGiftOrderRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const variant = await findVariantBySku(client, storeId, form.get("variant_sku") ?? "");
    if (!variant) throw new Error(`no variant with SKU ${form.get("variant_sku") ?? ""} in the store`);
    const gift = await createGiftOrder(client, orgId, {
      storeId,
      companyId: form.get("company_id") ?? "",
      message: form.get("message") || null,
      recipients: [{
        name: form.get("recipient_name") ?? "",
        email: form.get("recipient_email") ?? "",
        address: {},
        lines: [{ variantId: variant.id, quantity: Number(form.get("quantity") ?? 1) }],
      }],
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_gift_orders", entityId: gift.id, action: "mv_gift_order_created", details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function giftOrderActionRoute(client, orgId, { giftOrderId, action, memberId, traceId }) {
  try {
    const gift = action === "submit" ? await submitGiftOrder(client, orgId, giftOrderId) : await fulfillGiftOrder(client, orgId, giftOrderId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_gift_orders", entityId: gift.id, action: `mv_gift_order_${action}`, details: {}, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createPosOrderRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const variant = await findVariantBySku(client, storeId, form.get("variant_sku") ?? "");
    if (!variant) throw new Error(`no variant with SKU ${form.get("variant_sku") ?? ""} in the store`);
    const order = await createPosOrder(client, orgId, {
      storeId,
      lines: [{ variantId: variant.id, quantity: Number(form.get("quantity") ?? 1) }],
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "mv_order_channels", entityId: order.orderId, action: "mv_pos_order_created", details: { totalMinor: order.totalMinor }, traceId });
    return { status: 303, redirect: "/admin/vendors" };
  } catch (err) {
    return vendorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function videosPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const videos = storeId ? await listVideosForAdmin(client, orgId, storeId) : [];
  const { rows: products } = storeId
    ? await client.query("SELECT id, name, slug FROM products WHERE store_id = $1 AND status = 'active' ORDER BY name ASC LIMIT 200", [storeId])
    : { rows: [] };
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Shoppable video</h1>
<p>A video is born draft and only a published one renders on the product page — the owner reviews every video first, like voice assets. The video URL must be https; a video with no playable URL can never render a dead player. Playing a video records a video_engaged event.</p>
<form method="get" action="/admin/videos"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<h2>Add a video</h2>
<form method="post" action="/admin/videos"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><label>Product <select name="product_id">${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Video URL (https) <input name="video_url" required></label> <label>Title <input name="title" required></label> <label>Caption <input name="caption"></label> <label>Thumbnail URL (https) <input name="thumbnail_url"></label> <button type="submit">Add video (draft)</button></form>
${table(["Product", "Title", "URL", "Status", ""], videos.map((v) => [escapeHtml(v.product_name), escapeHtml(v.title), escapeHtml(v.video_url), escapeHtml(v.status), v.status === "draft" ? `<form method="post" action="/admin/videos/${v.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/videos/${v.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : v.status === "approved" ? `<form method="post" action="/admin/videos/${v.id}/publish" style="display:inline"><button type="submit">Publish</button></form> <form method="post" action="/admin/videos/${v.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : ""]))}` : `<p>Select a store to manage its videos.</p>`}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Videos", body }) };
}

async function createVideoRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const video = await createVideo(client, orgId, storeId, form.get("product_id") ?? "", {
      videoUrl: (form.get("video_url") ?? "").trim(),
      title: (form.get("title") ?? "").trim(),
      caption: (form.get("caption") ?? "").trim() || null,
      thumbnailUrl: (form.get("thumbnail_url") ?? "").trim() || null,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ux_product_videos", entityId: video.id, action: "video_created", details: { productId: video.product_id }, traceId });
    return { status: 303, redirect: `/admin/videos?store=${storeId}` };
  } catch (err) {
    return videosPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function setVideoStatusRoute(client, orgId, { videoId, action, memberId, traceId }) {
  try {
    const { rows: [video] } = await client.query("SELECT store_id FROM ux_product_videos WHERE id = $1", [videoId]);
    const to = action === "approve" ? "approved" : action === "publish" ? "published" : "rejected";
    await setVideoStatus(client, orgId, videoId, to);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ux_product_videos", entityId: videoId, action: `video_${to}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/videos?store=${video?.store_id ?? ""}` };
  } catch (err) {
    return videosPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

// --- P1 Growth (Enterprise P1: Radar, Demand, Negotiation, Creatives, CLV, Cross-Store) ---

async function p1HubPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [counts] } = await client.query(
    `SELECT
       (SELECT count(*)::int FROM p1_price_events WHERE org_id = $1 AND status = 'open') AS open_events,
       (SELECT count(*)::int FROM p1_stockout_warnings WHERE org_id = $1 AND status = 'open') AS open_warnings,
       (SELECT count(*)::int FROM p1_churn_signals WHERE org_id = $1 AND status = 'open') AS open_signals,
       (SELECT count(*)::int FROM p1_negotiations WHERE org_id = $1 AND status IN ('draft', 'proposed')) AS open_negotiations,
       (SELECT count(*)::int FROM p1_creatives WHERE org_id = $1 AND status = 'active') AS active_creatives,
       (SELECT count(*)::int FROM p1_allocations WHERE org_id = $1 AND status = 'proposed') AS proposed_allocations`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>P1 Growth</h1>
<p>Competitor radar, demand forecasts, supplier negotiations, creative tests, customer lifetime value and cross-store reallocation — every number below comes from recorded rows, and every recommendation is a plan, not an action.</p>
${table(["Module", "What it does", "Open", ""], [
  ["Competitor Radar", "Competitor prices, watched for moves beyond 5%", String(counts.open_events), `<a href="/admin/p1/competitors">Open</a>`],
  ["Demand Engine", "Forecasts from real paid orders; stockout warnings name the variant, the cover and the lead time", String(counts.open_warnings), `<a href="/admin/p1/demand">Open</a>`],
  ["Supplier Negotiation", "Every step recorded; acceptance needs the owner and the margin floor", String(counts.open_negotiations), `<a href="/admin/p1/negotiations">Open</a>`],
  ["Creative Lab", "A winner needs 100 impressions per variant; activation needs owner approval and an ads budget", String(counts.active_creatives), `<a href="/admin/p1/creatives">Open</a>`],
  ["Customer Lifetime Value", "Cohorts by first-order month; reports show cohorts, never buyer PII", String(counts.open_signals), `<a href="/admin/p1/clv">Open</a>`],
  ["Cross-Store Optimization", "Reallocation ranked by measured contribution per unit; the owner approves before money moves", String(counts.proposed_allocations), `<a href="/admin/p1/cross-store">Open</a>`],
])}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "P1 Growth", body }) };
}

async function p1CompetitorsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const competitors = storeId ? await listCompetitors(client, orgId, storeId) : [];
  const events = storeId ? await listPriceEvents(client, orgId, storeId) : [];
  const { rows: products } = storeId
    ? await client.query("SELECT id, name FROM products WHERE store_id = $1 AND status = 'active' ORDER BY name ASC LIMIT 200", [storeId])
    : { rows: [] };
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Competitor Radar</h1>
<p>Manual and test observations only — live scraping needs the owner's explicit yes. A move beyond 5% opens a price event, and the observation is recorded as a forecast prediction so the Radar's own accuracy can be graded.</p>
<form method="get" action="/admin/p1/competitors"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<h2>Add a competitor</h2>
<form method="post" action="/admin/p1/competitors"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><label>Name <input name="name" required></label> <label>Source <select name="source"><option value="manual">manual</option><option value="test">test</option></select></label> <label>URL <input name="url"></label> <button type="submit">Add competitor</button></form>
<h2>Record a price</h2>
<form method="post" action="/admin/p1/competitors/prices"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><label>Competitor <select name="competitor_id">${competitors.map((x) => `<option value="${x.id}">${escapeHtml(x.name)}</option>`).join("")}</select></label> <label>Product <select name="product_id"><option value="">— no product —</option>${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Price (minor) <input name="price_minor" inputmode="numeric" required></label> <label>Currency <input name="currency" value="USD" maxlength="3" required></label> <label>Source <select name="source"><option value="manual">manual</option><option value="test">test</option></select></label> <button type="submit">Record price</button></form>
${table(["Competitor", "Source", "Status", ""], competitors.map((x) => [escapeHtml(x.name), escapeHtml(x.source), escapeHtml(x.status), x.status === "active" ? `<form method="post" action="/admin/p1/competitors/${x.id}/archive" style="display:inline"><button type="submit">Archive</button></form>` : ""]))}
<h2>Price events</h2>
${table(["Competitor", "Old", "New", "Move", "Status", ""], events.map((e) => {
  const comp = competitors.find((x) => x.id === e.competitor_id);
  return [escapeHtml(comp?.name ?? e.competitor_id), String(e.old_price_minor), String(e.new_price_minor), `${e.delta_bps} bps`, escapeHtml(e.status), e.status === "open" ? `<form method="post" action="/admin/p1/competitors/events/${e.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/p1/competitors/events/${e.id}/dismiss" style="display:inline"><button type="submit">Dismiss</button></form>` : ""];
}))}` : `<p>Select a store to manage its competitors.</p>`}
<p><a href="/admin/p1">Back to P1 Growth</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Competitor Radar", body }) };
}

async function p1DemandPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const forecasts = storeId ? await listForecasts(client, orgId, storeId) : [];
  const warnings = storeId ? await listStockoutWarnings(client, orgId, storeId) : [];
  const { rows: variants } = storeId
    ? await client.query("SELECT v.id, v.sku, p.name FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.store_id = $1 AND v.status = 'active' ORDER BY p.name ASC LIMIT 200", [storeId])
    : { rows: [] };
  const cashByForecast = {};
  for (const f of forecasts.filter((x) => x.status === "active")) {
    cashByForecast[f.id] = await cashRequirementForForecast(client, orgId, f.id);
  }
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Predictive Demand</h1>
<p>Forecasts come from real paid orders (28-day moving average plus a same-weekday seasonality factor) — never from a guess. A forecast names its inputs and its confidence; a stockout warning names the variant, the days of cover left and the supplier lead time.</p>
<form method="get" action="/admin/p1/demand"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<h2>Generate a forecast</h2>
<form method="post" action="/admin/p1/demand/forecasts"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><label>Variant <select name="variant_id">${variants.map((v) => `<option value="${v.id}">${escapeHtml(v.name)} (${escapeHtml(v.sku)})</option>`).join("")}</select></label> <label>Horizon (days) <input name="horizon_days" value="30" inputmode="numeric"></label> <button type="submit">Generate forecast</button></form>
<form method="post" action="/admin/p1/demand/stockouts" style="display:inline"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><button type="submit">Check stockouts now</button></form>
<h2>Forecasts</h2>
${table(["Variant", "Horizon", "Forecast units", "Daily rate", "Confidence", "Method", "Cash needed", "Status"], forecasts.map((f) => {
  const v = variants.find((x) => x.id === f.variant_id);
  const cash = cashByForecast[f.id];
  return [escapeHtml(v ? `${v.name} (${v.sku})` : f.variant_id), String(f.horizon_days), String(Number(f.forecast_units).toFixed(1)), String(Number(f.daily_rate).toFixed(2)), `${Number(f.confidence_bps) / 100}%`, escapeHtml(f.method), cash ? (cash.cashMinor === null ? `unknown — ${escapeHtml(cash.unknown)}` : String(cash.cashMinor)) : "—", escapeHtml(f.status)];
}))}
<h2>Stockout warnings</h2>
${table(["Variant", "Days of cover", "Lead time", "Status", ""], warnings.map((w) => {
  const v = variants.find((x) => x.id === w.variant_id);
  return [escapeHtml(v ? `${v.name} (${v.sku})` : w.variant_id), String(Number(w.days_of_cover).toFixed(1)), w.lead_time_days === null ? "unknown" : String(w.lead_time_days), escapeHtml(w.status), w.status === "open" ? `<form method="post" action="/admin/p1/demand/warnings/${w.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form>` : w.status === "acknowledged" ? `<form method="post" action="/admin/p1/demand/warnings/${w.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>` : ""];
}))}` : `<p>Select a store to forecast demand.</p>`}
<p><a href="/admin/p1">Back to P1 Growth</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Predictive Demand", body }) };
}

async function p1NegotiationsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const negotiations = await listNegotiations(client, orgId, {});
  const { rows: suppliers } = await client.query("SELECT id, name, adapter FROM suppliers WHERE org_id = $1 ORDER BY name", [orgId]);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Supplier Negotiation</h1>
<p>Every step is recorded. The adapter channel is gated on the supplier adapter's verified capabilities — the same rule as placing a supplier order. Accepting terms needs the owner's approval and the target price must clear the variant margin floor.</p>
<h2>Start a negotiation</h2>
<form method="post" action="/admin/p1/negotiations"><label>Supplier <select name="supplier_id">${suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.adapter)})</option>`).join("")}</select></label> <label>Channel <select name="channel"><option value="manual">manual</option><option value="email">email</option><option value="adapter">adapter</option></select></label> <button type="submit">Start negotiation (draft)</button></form>
${table(["Supplier", "Channel", "Status", "Terms", ""], negotiations.map((n) => {
  const s = suppliers.find((x) => x.id === n.supplier_id);
  return [escapeHtml(s?.name ?? n.supplier_id), escapeHtml(n.channel), escapeHtml(n.status), escapeHtml(JSON.stringify(n.terms ?? {})), `<a href="/admin/p1/negotiations/${n.id}">Open</a>`];
}))}
<p><a href="/admin/p1">Back to P1 Growth</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Negotiation", body }) };
}

async function p1NegotiationDetailPage(client, orgId, negotiationId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [negotiation] } = await client.query("SELECT * FROM p1_negotiations WHERE id = $1 AND org_id = $2", [negotiationId, orgId]);
  if (!negotiation) return { status: 404, html: "<h1>Not found</h1>" };
  const steps = await listNegotiationSteps(client, orgId, negotiation.id);
  const { rows: [supplier] } = await client.query("SELECT name FROM suppliers WHERE id = $1", [negotiation.supplier_id]);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Negotiation with ${escapeHtml(supplier?.name ?? negotiation.supplier_id)}</h1>
<p>Channel: ${escapeHtml(negotiation.channel)} — Status: ${escapeHtml(negotiation.status)} — Terms: ${escapeHtml(JSON.stringify(negotiation.terms ?? {}))}</p>
${negotiation.status === "draft" ? `<h2>Propose terms</h2>
<form method="post" action="/admin/p1/negotiations/${negotiation.id}/propose"><label>Message <input name="message" required></label> <label>Target price (minor) <input name="target_price_minor" inputmode="numeric"></label> <label>Volume <input name="volume" inputmode="numeric"></label> <label>Discount (bps) <input name="discount_bps" inputmode="numeric"></label> <button type="submit">Propose</button></form>` : ""}
${negotiation.status === "proposed" ? `<h2>Counter-offer</h2>
<form method="post" action="/admin/p1/negotiations/${negotiation.id}/counter"><label>Message <input name="message" required></label> <label>Target price (minor) <input name="target_price_minor" inputmode="numeric"></label> <label>Volume <input name="volume" inputmode="numeric"></label> <label>Discount (bps) <input name="discount_bps" inputmode="numeric"></label> <button type="submit">Counter</button></form>
<form method="post" action="/admin/p1/negotiations/${negotiation.id}/accept" style="display:inline"><button type="submit">Accept (owner approval)</button></form> <form method="post" action="/admin/p1/negotiations/${negotiation.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : ""}
${["draft", "proposed"].includes(negotiation.status) ? `<form method="post" action="/admin/p1/negotiations/${negotiation.id}/expire" style="display:inline"><button type="submit">Expire</button></form>` : ""}
<h2>Steps</h2>
${table(["Actor", "Message", "Terms", "When"], steps.map((s) => [escapeHtml(s.actor), escapeHtml(s.message), escapeHtml(JSON.stringify(s.terms ?? {})), String(s.created_at)]))}
<p><a href="/admin/p1/negotiations">Back to negotiations</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Negotiation", body }) };
}

async function p1CreativesPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const creatives = storeId ? await listCreatives(client, orgId, storeId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Creative Performance Lab</h1>
<p>Variants are tested with real results. A winner needs 100 impressions on every variant it is compared against — the same rule as the Experimentation Lab. A creative never spends without the ad budget cap and the owner's explicit approval.</p>
<form method="get" action="/admin/p1/creatives"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<h2>Create a creative</h2>
<form method="post" action="/admin/p1/creatives"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><label>Name <input name="name" required></label> <label>Kind <select name="kind"><option value="ad">ad</option><option value="landing">landing</option></select></label> <button type="submit">Create creative (draft)</button></form>
${table(["Name", "Kind", "Status", "Owner approved", ""], creatives.map((x) => [escapeHtml(x.name), escapeHtml(x.kind), escapeHtml(x.status), x.owner_approved ? "yes" : "no", `<a href="/admin/p1/creatives/${x.id}">Open</a>`]))}` : `<p>Select a store to manage its creatives.</p>`}
<p><a href="/admin/p1">Back to P1 Growth</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Creative Lab", body }) };
}

async function p1CreativeDetailPage(client, orgId, creativeId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [creative] } = await client.query("SELECT * FROM p1_creatives WHERE id = $1 AND org_id = $2", [creativeId, orgId]);
  if (!creative) return { status: 404, html: "<h1>Not found</h1>" };
  const variants = await listCreativeVariants(client, orgId, creative.id);
  const winner = await pickCreativeWinner(client, orgId, creative.id);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>${escapeHtml(creative.name)}</h1>
<p>Kind: ${escapeHtml(creative.kind)} — Status: ${escapeHtml(creative.status)} — Owner approved: ${creative.owner_approved ? "yes" : "no"}</p>
<p><strong>Winner:</strong> ${winner.winner ? `${escapeHtml(winner.winner.name)} — ${escapeHtml(winner.reason)}` : escapeHtml(winner.reason)}</p>
${["draft", "paused"].includes(creative.status) ? `${creative.owner_approved ? "" : `<form method="post" action="/admin/p1/creatives/${creative.id}/approve" style="display:inline"><button type="submit">Approve (owner)</button></form> `}<form method="post" action="/admin/p1/creatives/${creative.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : ""}
${creative.status === "active" ? `<form method="post" action="/admin/p1/creatives/${creative.id}/pause" style="display:inline"><button type="submit">Pause</button></form>` : ""}
${creative.status !== "archived" ? ` <form method="post" action="/admin/p1/creatives/${creative.id}/archive" style="display:inline"><button type="submit">Archive</button></form>` : ""}
<h2>Variants</h2>
${table(["Name", "Impressions", "Clicks", "Conversions", "Spend", "Conversion rate"], variants.map((v) => [escapeHtml(v.name), String(v.impressions), String(v.clicks), String(v.conversions), String(v.spend_minor), v.impressions > 0 ? `${((v.conversions / v.impressions) * 100).toFixed(2)}%` : "—"]))}
<h2>Add a variant</h2>
<form method="post" action="/admin/p1/creatives/${creative.id}/variants"><label>Name <input name="name" required></label> <label>Headline <input name="headline"></label> <button type="submit">Add variant</button></form>
<h2>Record results</h2>
<form method="post" action="/admin/p1/creatives/${creative.id}/results"><label>Variant <select name="variant_id">${variants.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join("")}</select></label> <label>Impressions <input name="impressions" inputmode="numeric" required></label> <label>Clicks <input name="clicks" inputmode="numeric" required></label> <label>Conversions <input name="conversions" inputmode="numeric" required></label> <label>Spend (minor) <input name="spend_minor" inputmode="numeric" required></label> <label>Period start <input name="period_start" type="date" required></label> <label>Period end <input name="period_end" type="date" required></label> <button type="submit">Record results</button></form>
<p><a href="/admin/p1/creatives">Back to creatives</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Creative", body }) };
}

async function p1ClvPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const cohorts = storeId ? await listCohorts(client, orgId, storeId) : [];
  const signals = storeId ? await listChurnSignals(client, orgId, storeId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Customer Lifetime Value</h1>
<p>Cohorts by first-order month, from real orders only. Reports show cohorts — never buyer PII. A churn signal names the customer internally and the signal, never an invented reason.</p>
<form method="get" action="/admin/p1/clv"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<form method="post" action="/admin/p1/clv/cohorts" style="display:inline"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><button type="submit">Compute cohorts</button></form> <form method="post" action="/admin/p1/clv/signals" style="display:inline"><input type="hidden" name="store_id" value="${escapeHtml(storeId)}"><button type="submit">Detect churn signals</button></form>
<h2>Cohorts</h2>
${table(["Cohort", "Customers", "Total revenue", "Avg CLV", "Churn rate"], cohorts.map((x) => [escapeHtml(x.cohort_key), String(x.customers_count), String(x.total_revenue_minor), String(x.avg_clv_minor), `${Number(x.churn_rate_bps) / 100}%`]))}
<h2>Churn signals</h2>
${table(["Customer", "Signal", "Detail", "Status", ""], signals.map((s) => [escapeHtml(s.customer_id.slice(0, 8)), escapeHtml(s.signal), escapeHtml(JSON.stringify(s.detail ?? {})), escapeHtml(s.status), s.status === "open" ? `<form method="post" action="/admin/p1/clv/signals/${s.id}/action" style="display:inline"><button type="submit">Mark actioned</button></form> <form method="post" action="/admin/p1/clv/signals/${s.id}/dismiss" style="display:inline"><button type="submit">Dismiss</button></form>` : ""]))}` : `<p>Select a store to see its cohorts.</p>`}
<p><a href="/admin/p1">Back to P1 Growth</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Customer Lifetime Value", body }) };
}

async function p1CrossStorePage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const allocations = await listAllocations(client, orgId, {});
  const { rows: products } = await client.query("SELECT id, name, store_id FROM products WHERE status = 'active' ORDER BY name ASC LIMIT 200");
  const scoresByStore = {};
  for (const st of stores) {
    scoresByStore[st.id] = await listStoreScores(client, orgId, st.id);
  }
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Cross-Store Optimization</h1>
<p>Products and budget go to the best-performing store by measured contribution per unit — never by guess. A reallocation is a plan: the owner approves before money moves, and the physical transfer stays the owner's action.</p>
<form method="post" action="/admin/p1/cross-store/scores" style="display:inline"><button type="submit">Score all stores (30 days)</button></form>
<h2>Latest scores</h2>
${table(["Store", "Period", "Contribution / unit", "Orders"], stores.flatMap((st) => (scoresByStore[st.id] ?? []).slice(0, 1).map((s) => [escapeHtml(st.name), `${String(s.period_start).slice(0, 10)} to ${String(s.period_end).slice(0, 10)}`, String(s.contribution_per_unit_minor), String(s.orders_count)])))}
<h2>Propose a reallocation</h2>
<form method="post" action="/admin/p1/cross-store/allocations"><label>Product <select name="product_id">${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>From store <select name="from_store_id">${stores.map((st) => `<option value="${st.id}">${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>To store <select name="to_store_id">${stores.map((st) => `<option value="${st.id}">${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Units <input name="units" inputmode="numeric" required></label> <button type="submit">Propose allocation</button></form>
<h2>Allocations</h2>
${table(["Product", "From", "To", "Units", "Expected contribution", "Status", ""], allocations.map((a) => {
  const p = products.find((x) => x.id === a.product_id);
  const from = stores.find((x) => x.id === a.from_store_id);
  const to = stores.find((x) => x.id === a.to_store_id);
  return [escapeHtml(p?.name ?? a.product_id), escapeHtml(from?.name ?? a.from_store_id), escapeHtml(to?.name ?? a.to_store_id), String(a.units), String(a.expected_contribution_minor), escapeHtml(a.status), a.status === "proposed" ? `<form method="post" action="/admin/p1/cross-store/allocations/${a.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/p1/cross-store/allocations/${a.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : a.status === "approved" ? `<form method="post" action="/admin/p1/cross-store/allocations/${a.id}/execute" style="display:inline"><button type="submit">Execute</button></form>` : ""];
}))}
<p><a href="/admin/p1">Back to P1 Growth</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Cross-Store Optimization", body }) };
}

// --- Ads Hub routes ---

async function adsHubConnectRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const provider = form.get("provider") ?? "";
    const authRef = (form.get("auth_ref") ?? "").trim();
    const config = await connectProvider(client, orgId, storeId, { provider, authRef });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_provider_configs", entityId: config.id, action: "ads_hub_provider_connected", details: { provider, store_id: storeId }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/providers/${config.id}` };
  } catch (err) {
    return adsHubProvidersPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubDisconnectRoute(client, orgId, { configId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const { rows: [config] } = await client.query("SELECT store_id FROM ads_hub_provider_configs WHERE id = $1 AND org_id = $2", [configId, orgId]);
    const updated = await disconnectProvider(client, orgId, configId);
    if (!updated) {
      const orgName = await getOrgName(client, orgId);
      return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This provider connection does not exist.</p>" }) };
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_provider_configs", entityId: configId, action: "ads_hub_provider_disconnected", details: {}, traceId });
    return { status: 303, redirect: `/admin/ads/hub/providers?store=${config?.store_id ?? ""}` };
  } catch (err) {
    return adsHubProvidersPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubDiscoverRoute(client, orgId, { configId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const result = await discoverPermissions(client, orgId, configId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_provider_configs", entityId: configId, action: "ads_hub_permissions_discovered", details: { provider: result.provider, granted: result.granted, missing: result.missing }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/providers/${configId}` };
  } catch (err) {
    return adsHubProviderDetailPage(client, orgId, configId, err.message);
  }
}

async function adsHubGenerateFeedRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const provider = form.get("provider") ?? "";
    const { feed } = await generateFeed(client, orgId, storeId, provider);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_feeds", entityId: feed.id, action: "ads_hub_feed_generated", details: { provider, store_id: storeId, row_count: feed.row_count }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/feeds/${feed.id}` };
  } catch (err) {
    return adsHubFeedsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubConfigureTrackingRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const provider = form.get("provider") ?? "";
    const trackingType = form.get("tracking_type") ?? "manual";
    const identifier = (form.get("identifier") ?? "").trim();
    const tracking = await configureTracking(client, orgId, storeId, { provider, trackingType, config: identifier ? { identifier } : {} });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_tracking", entityId: tracking.id, action: "ads_hub_tracking_configured", details: { provider, tracking_type: trackingType }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/tracking?store=${storeId}` };
  } catch (err) {
    return adsHubTrackingPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubVerifyTrackingRoute(client, orgId, { trackingId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const { rows: [tracking] } = await client.query("SELECT store_id FROM ads_hub_tracking WHERE id = $1 AND org_id = $2", [trackingId, orgId]);
    await verifyTracking(client, orgId, trackingId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_tracking", entityId: trackingId, action: "ads_hub_tracking_verified", details: {}, traceId });
    return { status: 303, redirect: `/admin/ads/hub/tracking?store=${tracking?.store_id ?? ""}` };
  } catch (err) {
    return adsHubTrackingPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubCreateCampaignRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const provider = form.get("provider") ?? "";
    const name = (form.get("name") ?? "").trim();
    const dailyBudgetMinor = Number(form.get("daily_budget_minor") ?? 0);
    const currency = (form.get("currency") ?? "").trim() || "USD";
    const campaign = await createHubCampaign(client, orgId, storeId, { provider, name, dailyBudgetMinor, currency });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ad_campaign", entityId: campaign.id, action: "ads_hub_campaign_created", details: { provider, name }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/campaigns?store=${storeId}` };
  } catch (err) {
    return adsHubCampaignsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubImportPerformanceRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const provider = form.get("provider") ?? "";
    const num = (k) => Number(form.get(k) ?? 0);
    const imported = await importPerformance(client, orgId, storeId, {
      provider,
      rows: [{
        campaignName: (form.get("campaign_name") ?? "").trim(),
        metricDate: (form.get("metric_date") ?? "").trim(),
        spendMinor: num("spend_minor"), impressions: num("impressions"),
        clicks: num("clicks"), conversions: num("conversions"), revenueMinor: num("revenue_minor"),
      }],
    });
    for (const row of imported) {
      await writeAdminAudit(client, { orgId, memberId, entityType: "ad_metrics", entityId: row.id, action: "ads_hub_performance_imported", details: { provider, campaign: row.campaignName, metric_date: row.metricDate }, traceId });
    }
    return { status: 303, redirect: `/admin/ads/hub/performance?store=${storeId}` };
  } catch (err) {
    return adsHubPerformancePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubAttributeOrderRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const orderId = form.get("order_id") ?? "";
    const sessionTokenHash = (form.get("session_token_hash") ?? "").trim();
    const model = form.get("model") ?? "first_touch";
    const result = await attributeOrder(client, orgId, { orderId, sessionTokenHash, model });
    if (!result) {
      return adsHubAttributionPage(client, orgId, { searchParams: new URLSearchParams() }, "No ad click recorded for that session — record the click first.");
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_attributions", entityId: result.attribution.id, action: "ads_hub_order_attributed", details: { order_id: orderId, model }, traceId });
    return { status: 303, redirect: "/admin/ads/hub/attribution" };
  } catch (err) {
    return adsHubAttributionPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubRecommendRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const created = await recommendBudget(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_optimizations", entityId: storeId, action: "ads_hub_recommendations_generated", details: { store_id: storeId, count: created.length }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/optimizations?store=${storeId}` };
  } catch (err) {
    return adsHubOptimizationsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubMonitorRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    const created = await monitorCampaigns(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_alerts", entityId: storeId, action: "ads_hub_monitoring_run", details: { store_id: storeId, alerts: created.length }, traceId });
    return { status: 303, redirect: `/admin/ads/hub/monitoring?store=${storeId}` };
  } catch (err) {
    return adsHubMonitoringPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubOptimizationActionRoute(client, orgId, { optimizationId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const { rows: [rec] } = await client.query("SELECT store_id FROM ads_hub_optimizations WHERE id = $1 AND org_id = $2", [optimizationId, orgId]);
    let updated = null;
    if (action === "approve") updated = await approveOptimization(client, orgId, optimizationId);
    else if (action === "reject") updated = await rejectOptimization(client, orgId, optimizationId);
    else updated = await applyOptimization(client, orgId, optimizationId);
    if (!updated) {
      return adsHubOptimizationsPage(client, orgId, { searchParams: new URLSearchParams() }, "That recommendation cannot move from its current status — it may already be decided, or it needs approval before it can be marked applied.");
    }
    const auditAction = action === "approve" ? "ads_hub_optimization_approved" : action === "reject" ? "ads_hub_optimization_rejected" : "ads_hub_optimization_applied";
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_optimizations", entityId: optimizationId, action: auditAction, details: {}, traceId });
    return { status: 303, redirect: `/admin/ads/hub/optimizations?store=${rec?.store_id ?? ""}` };
  } catch (err) {
    return adsHubOptimizationsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function adsHubAlertActionRoute(client, orgId, { alertId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ads.manage");
  if (denied) return denied;
  try {
    const { rows: [alert] } = await client.query("SELECT store_id FROM ads_hub_alerts WHERE id = $1 AND org_id = $2", [alertId, orgId]);
    let updated = null;
    if (action === "acknowledge") updated = await acknowledgeAlert(client, orgId, alertId);
    else updated = await resolveAlert(client, orgId, alertId);
    if (!updated) {
      return adsHubMonitoringPage(client, orgId, { searchParams: new URLSearchParams() }, "That alert cannot move from its current status.");
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "ads_hub_alerts", entityId: alertId, action: action === "acknowledge" ? "ads_hub_alert_acknowledged" : "ads_hub_alert_resolved", details: {}, traceId });
    return { status: 303, redirect: `/admin/ads/hub/monitoring?store=${alert?.store_id ?? ""}` };
  } catch (err) {
    return adsHubMonitoringPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

// --- BI Wave 1 (/admin/bi/*, Wave 0061) ---
// Server-rendered pages over the three BI engines. Amounts are
// integer minor units, formatted with formatPrice in the leak's own
// currency — never summed across currencies, never converted on a
// guessed rate. Unknowns stay unknown: supplier_cost_drift has no
// cost history to measure, so it is never shown as a number.

/** Dimension names that failed (or are unknown) in a catalog score —
// importValidation is weight 0 and informational, so it only
// counts as a gap when a failed import row actually references
// the product. */
function worstDimensions(dimensions) {
  return Object.entries(dimensions ?? {})
    .filter(([name, d]) => (name === "importValidation" ? d.status === "fail" : !d.passed))
    .map(([name, d]) => (d.status === "unknown" ? `${name} (unknown)` : name));
}

async function biLeaksPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const leakType = url.searchParams.get("leak_type") || "";
  const status = url.searchParams.get("status") || "";
  const leaks = await listLeaks(client, orgId, {
    storeId: storeId || null,
    from: from || null,
    to: to || null,
    leakType: leakType || null,
    status: status || null,
  });
  const thresholds = await listLeakThresholds(client, orgId, { storeId: storeId || null });
  const alerts = await listOpenAlerts(client, orgId);
  const store = stores.find((s) => s.id === storeId) ?? null;
  // Totals per leak type AND currency — adding minor units across
  // currencies would invent money, so each (type, currency) pair
  // gets its own total.
  const totals = new Map();
  for (const leak of leaks) {
    const key = `${leak.leakType}|${leak.currency}`;
    totals.set(key, (totals.get(key) ?? 0) + leak.amountMinor);
  }
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Profit Leakage</h1>
<p>Leaks detected from real rows only — refunds, chargebacks, below-floor discounts, unrecovered PSP fees and zero-conversion ad spend. Supplier cost drift is never shown as a number: no supplier cost history exists, so a drift cannot be measured.</p>
<form method="get" action="/admin/bi/leaks"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>From <input type="date" name="from" value="${escapeHtml(from)}"></label> <label>To <input type="date" name="to" value="${escapeHtml(to)}"></label> <label>Type <select name="leak_type"><option value="">All types</option>${LEAK_TYPES.map((t) => `<option value="${t}"${t === leakType ? " selected" : ""}>${escapeHtml(t)}</option>`).join("")}</select></label> <label>Status <select name="status"><option value="">All statuses</option>${["detected", "acknowledged", "resolved"].map((s) => `<option value="${s}"${s === status ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Detect leaks</h2>
<form method="post" action="/admin/bi/leaks/detect"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${today}"></label> <button type="submit">Detect leaks for this store and day</button></form>
<p>Detection runs in the store's default currency${store ? ` (${escapeHtml(store.default_currency)})` : ""}.</p>
<h2>Totals by type</h2>
${totals.size === 0 ? "<p>No leaks recorded for these filters.</p>" : table(
  ["Leak type", "Currency", "Total"],
  [...totals.entries()].sort().map(([key, minor]) => {
    const [type, currency] = key.split("|");
    return [escapeHtml(type), escapeHtml(currency), formatPrice(minor, currency)];
  }),
)}
<h2>Leaks</h2>
${table(["Date", "Store", "Type", "Amount", "Reference", "Status", ""], leaks.map((leak) => {
  const leakStore = stores.find((s) => s.id === leak.storeId);
  return [
    escapeHtml(leak.leakDate),
    escapeHtml(leakStore?.name ?? "—"),
    escapeHtml(leak.leakType),
    formatPrice(leak.amountMinor, leak.currency),
    escapeHtml(leak.referenceType ? `${leak.referenceType}:${String(leak.referenceId ?? "").slice(0, 8)}` : "—"),
    escapeHtml(leak.status),
    leak.status === "detected"
      ? `<form method="post" action="/admin/bi/leaks/${leak.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/bi/leaks/${leak.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
      : leak.status === "acknowledged"
        ? `<form method="post" action="/admin/bi/leaks/${leak.id}/resolve" style="display:inline"><button type="submit">Resolve</button></form>`
        : "",
  ];
}))}
<h2>Alert thresholds</h2>
<p>Per store, per leak type, in minor units of the store's currency. A type with no stored row uses the default shown.</p>
${table(["Leak type", "Threshold", "Enabled", "Source"], LEAK_TYPES.map((type) => {
  const stored = thresholds.find((t) => t.leakType === type);
  const minor = stored ? stored.thresholdMinor : DEFAULT_LEAK_THRESHOLDS[type];
  return [
    escapeHtml(type),
    store ? formatPrice(minor, store.default_currency) : `${minor} minor`,
    stored ? (stored.enabled ? "yes" : "no") : "yes",
    stored ? "stored" : "default",
  ];
}))}
<form method="post" action="/admin/bi/leaks/thresholds"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Type <select name="leak_type">${LEAK_TYPES.map((t) => `<option value="${t}">${escapeHtml(t)}</option>`).join("")}</select></label> <label>Threshold (minor) <input name="threshold_minor" type="number" min="0" required></label> <label>Enabled <select name="enabled"><option value="1">yes</option><option value="0">no</option></select></label> <button type="submit">Save threshold</button></form>
<h2>Open alerts</h2>
${alerts.length === 0 ? "<p>None.</p>" : table(
  ["Trigger", "Severity", "Message", ""],
  alerts.map((a) => [
    escapeHtml(a.trigger),
    escapeHtml(a.severity),
    escapeHtml(a.message),
    `<a href="/admin/ai/alerts/${a.id}">Resolve</a>`,
  ]),
)}
<p><a href="/admin/bi/catalog-quality">Catalog Quality</a> &middot; <a href="/admin/bi/supplier-risk">Supplier Risk</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Profit Leakage", body }) };
}

async function biDetectLeaksRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const storeId = form.get("store_id") ?? "";
  const date = (form.get("date") ?? "").trim() || new Date().toISOString().slice(0, 10);
  try {
    const { rows: [store] } = await client.query("SELECT default_currency FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
    if (!store) return biLeaksPage(client, orgId, { searchParams: new URLSearchParams() }, "Pick a store first.");
    const result = await detectProfitLeaks(client, orgId, { storeId, date, currency: store.default_currency });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_profit_leaks", entityId: storeId, action: "bi_leaks_detected", details: { store_id: storeId, date, leaks: result.leaks.length, total_minor: result.totalMinor, currency: store.default_currency }, traceId });
    return { status: 303, redirect: `/admin/bi/leaks?store=${storeId}&from=${date}&to=${date}` };
  } catch (err) {
    return biLeaksPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function biLeakActionRoute(client, orgId, { leakId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  try {
    const { rows: [leak] } = await client.query("SELECT store_id FROM bi_profit_leaks WHERE id = $1 AND org_id = $2", [leakId, orgId]);
    let updated = null;
    if (action === "acknowledge") updated = await acknowledgeLeak(client, orgId, leakId);
    else updated = await resolveLeak(client, orgId, leakId);
    if (!updated) {
      return biLeaksPage(client, orgId, { searchParams: new URLSearchParams() }, "That leak cannot move from its current status.");
    }
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_profit_leaks", entityId: leakId, action: action === "acknowledge" ? "bi_leak_acknowledged" : "bi_leak_resolved", details: {}, traceId });
    return { status: 303, redirect: `/admin/bi/leaks?store=${leak?.store_id ?? ""}` };
  } catch (err) {
    return biLeaksPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function biThresholdRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const storeId = form.get("store_id") ?? "";
  const leakType = form.get("leak_type") ?? "";
  try {
    const threshold = await setLeakThreshold(client, orgId, {
      storeId,
      leakType,
      thresholdMinor: Number(form.get("threshold_minor")),
      enabled: form.get("enabled") !== "0",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_leak_thresholds", entityId: threshold.id, action: "bi_leak_threshold_set", details: { store_id: storeId, leak_type: leakType, threshold_minor: threshold.thresholdMinor, enabled: threshold.enabled }, traceId });
    return { status: 303, redirect: `/admin/bi/leaks?store=${storeId}` };
  } catch (err) {
    return biLeaksPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function biCatalogQualityPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const worstFirst = url.searchParams.get("worst") === "1";
  const scores = await listCatalogScores(client, orgId, { storeId: storeId || null, limit: 100, worstFirst });
  const productIds = [...new Set(scores.map((s) => s.productId))];
  const { rows: products } = productIds.length === 0
    ? { rows: [] }
    : await client.query("SELECT id, name FROM products WHERE id = ANY($1::uuid[])", [productIds]);
  const names = new Map(products.map((p) => [p.id, p.name]));
  const bands = [
    ["90–100 (excellent)", (s) => s >= 90],
    ["70–89 (good)", (s) => s >= 70 && s < 90],
    ["50–69 (fair)", (s) => s >= 50 && s < 70],
    ["0–49 (poor)", (s) => s < 50],
  ];
  const average = scores.length === 0 ? null : Math.round(scores.reduce((sum, s) => sum + s.score, 0) / scores.length);
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Catalog Quality</h1>
<p>One score per product, 0–100, with the per-dimension breakdown — never a single opaque number. Dimensions: title (15), images (20), variants (20), SEO (15), brand (10), primary offer (10), collection (10).</p>
<form method="get" action="/admin/bi/catalog-quality"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label><input type="checkbox" name="worst" value="1"${worstFirst ? " checked" : ""}> Worst first</label> <button type="submit">Filter</button></form>
<h2>Recompute scores</h2>
<form method="post" action="/admin/bi/catalog-quality/recompute"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${today}"></label> <button type="submit">Recompute catalog scores</button></form>
<h2>Score distribution</h2>
<p>${scores.length === 0 ? "No scores recorded yet — recompute for a store first." : `Scored products: <strong>${scores.length}</strong> · Average score: <strong>${average}</strong>`}</p>
${table(["Band", "Products"], bands.map(([label, test]) => [escapeHtml(label), String(scores.filter((s) => test(s.score)).length)]))}
<h2>Products${worstFirst ? " — worst first" : ""}</h2>
${table(["Product", "Score", "Date", "Gaps"], scores.map((s) => {
  const gaps = worstDimensions(s.dimensions);
  return [
    escapeHtml(names.get(s.productId) ?? s.productId),
    String(s.score),
    escapeHtml(s.scoreDate),
    gaps.length === 0 ? "none — every dimension passes" : escapeHtml(gaps.join(", ")),
  ];
}))}
<p><a href="/admin/bi/leaks">Profit Leakage</a> &middot; <a href="/admin/bi/supplier-risk">Supplier Risk</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Catalog Quality", body }) };
}

async function biCatalogRecomputeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const storeId = form.get("store_id") ?? "";
  const date = (form.get("date") ?? "").trim() || new Date().toISOString().slice(0, 10);
  try {
    const result = await scoreCatalog(client, orgId, { storeId, date });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_catalog_scores", entityId: storeId, action: "bi_catalog_recomputed", details: { store_id: storeId, date, scored: result.scored, average_score: result.averageScore }, traceId });
    return { status: 303, redirect: `/admin/bi/catalog-quality?store=${storeId}&worst=1` };
  } catch (err) {
    return biCatalogQualityPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function biSupplierRiskPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const requestedStore = url.searchParams.get("store") || "";
  const storeId = requestedStore || stores[0]?.id || "";
  const date = url.searchParams.get("date") || "";
  let rows = [];
  if (storeId) {
    rows = await listSupplierRisk(client, orgId, { storeId, date: date || undefined });
  }
  const supplierIds = [...new Set(rows.map((r) => r.supplier_id))];
  const { rows: suppliers } = supplierIds.length === 0
    ? { rows: [] }
    : await client.query("SELECT id, name FROM suppliers WHERE id = ANY($1::uuid[])", [supplierIds]);
  const names = new Map(suppliers.map((s) => [s.id, s.name]));
  const today = new Date().toISOString().slice(0, 10);
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Supplier Risk</h1>
<p>Riskiest first, 0–100. A score of ${BI_RISK_ALERT_SCORE} or more opens an alert. A supplier carrying more than 50% of a store's paid order value is flagged — concentration over ${BI_RISK_CONCENTRATION_MAX_BPS} bps. Unknown is never zero: a factor with no data behind it says so.</p>
<form method="get" action="/admin/bi/supplier-risk"><label>Store <select name="store"><option value="">All stores</option>${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${escapeHtml(date)}"></label> <button type="submit">Filter</button></form>
<h2>Score suppliers</h2>
${stores.length === 0 ? "<p>No store yet — create one first.</p>" : `<form method="post" action="/admin/bi/supplier-risk/score"><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Date <input type="date" name="date" value="${today}"></label> <button type="submit">Score supplier risk now</button></form>`}
<h2>Suppliers — riskiest first</h2>
${rows.length === 0 ? "<p>No risk scores recorded yet — score a store first.</p>" : table(["Supplier", "Risk score", "Date", "On-time", "Defect", "Refund", "Concentration", "Cost drift"], rows.map((r) => {
  const f = r.factors ?? {};
  const concentration = f.concentration_bps === null || f.concentration_bps === undefined
    ? "unknown (no paid orders)"
    : `${(f.concentration_bps / 100).toFixed(1)}%${f.concentration_flag ? " — over the 50% limit" : ""}`;
  const drift = f.cost_drift === "no_history"
    ? "unknown — no purchase history"
    : f.cost_drift === "insufficient_history"
      ? "unknown — only one purchase"
      : f.cost_drift === "zero_base_cost"
        ? `${f.cost_drift_minor} minor (bps unknown — first cost was zero)`
        : f.cost_drift === "measured"
          ? `${f.cost_drift_minor} minor, ${f.cost_drift_bps} bps`
          : "unknown";
  const bps = (v) => (v === null || v === undefined ? "unknown" : `${v} bps`);
  return [
    escapeHtml(names.get(r.supplier_id) ?? r.supplier_id),
    `${r.risk_score}${r.risk_score >= BI_RISK_ALERT_SCORE ? " — alert" : ""}`,
    escapeHtml(String(r.score_date).slice(0, 10)),
    bps(f.on_time_bps),
    bps(f.defect_bps),
    bps(f.refund_bps),
    escapeHtml(concentration),
    escapeHtml(drift),
  ];
}))}
<p><a href="/admin/bi/leaks">Profit Leakage</a> &middot; <a href="/admin/bi/catalog-quality">Catalog Quality</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Risk", body }) };
}

async function biSupplierRiskScoreRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "bi.manage");
  if (denied) return denied;
  const storeId = form.get("store_id") ?? "";
  const date = (form.get("date") ?? "").trim() || new Date().toISOString().slice(0, 10);
  try {
    const result = await scoreSupplierRisk(client, orgId, { storeId, date });
    await writeAdminAudit(client, { orgId, memberId, entityType: "bi_supplier_risk_scores", entityId: storeId, action: "bi_supplier_risk_scored", details: { store_id: storeId, date, scored: result.scored, alerts_opened: result.alertsOpened }, traceId });
    return { status: 303, redirect: `/admin/bi/supplier-risk?store=${storeId}&date=${date}` };
  } catch (err) {
    return biSupplierRiskPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

// --- P1 routes ---

const p1StoreOf = async (client, form, param) => {
  const storeId = form.get(param) ?? "";
  return storeId;
};

async function p1CreateCompetitorRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const competitor = await createCompetitor(client, orgId, storeId, {
      name: (form.get("name") ?? "").trim(),
      source: form.get("source") ?? "manual",
      url: (form.get("url") ?? "").trim() || null,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_competitors", entityId: competitor.id, action: "p1_competitor_created", details: { name: competitor.name }, traceId });
    return { status: 303, redirect: `/admin/p1/competitors?store=${storeId}` };
  } catch (err) {
    return p1CompetitorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1RecordCompetitorPriceRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const { event } = await recordCompetitorPrice(client, orgId, storeId, form.get("competitor_id") ?? "", {
      productId: (form.get("product_id") ?? "").trim() || null,
      priceMinor: Number(form.get("price_minor")),
      currency: (form.get("currency") ?? "USD").trim().toUpperCase(),
      source: form.get("source") ?? "manual",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_competitor_prices", entityId: form.get("competitor_id") ?? "", action: "p1_competitor_price_recorded", details: { eventId: event?.id ?? null }, traceId });
    return { status: 303, redirect: `/admin/p1/competitors?store=${storeId}` };
  } catch (err) {
    return p1CompetitorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1CompetitorActionRoute(client, orgId, { competitorId, action, memberId, traceId }) {
  try {
    const { rows: [competitor] } = await client.query("SELECT store_id FROM p1_competitors WHERE id = $1", [competitorId]);
    if (action === "archive") await archiveCompetitor(client, orgId, competitorId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_competitors", entityId: competitorId, action: `p1_competitor_${action}d`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p1/competitors?store=${competitor?.store_id ?? ""}` };
  } catch (err) {
    return p1CompetitorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1PriceEventActionRoute(client, orgId, { eventId, action, memberId, traceId }) {
  try {
    const { rows: [event] } = await client.query("SELECT store_id FROM p1_price_events WHERE id = $1", [eventId]);
    if (action === "acknowledge") await acknowledgePriceEvent(client, orgId, eventId);
    else await dismissPriceEvent(client, orgId, eventId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_price_events", entityId: eventId, action: `p1_price_event_${action === "acknowledge" ? "acknowledged" : "dismissed"}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p1/competitors?store=${event?.store_id ?? ""}` };
  } catch (err) {
    return p1CompetitorsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1GenerateForecastRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const forecast = await generateForecast(client, orgId, storeId, form.get("variant_id") ?? "", {
      horizonDays: Number(form.get("horizon_days") ?? 30),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_demand_forecasts", entityId: forecast.id, action: "p1_forecast_generated", details: { variantId: forecast.variant_id }, traceId });
    return { status: 303, redirect: `/admin/p1/demand?store=${storeId}` };
  } catch (err) {
    return p1DemandPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1CheckStockoutsRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const { warnings } = await checkStockouts(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_stockout_warnings", entityId: storeId, action: "p1_stockouts_checked", details: { warnings: warnings.length }, traceId });
    return { status: 303, redirect: `/admin/p1/demand?store=${storeId}` };
  } catch (err) {
    return p1DemandPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1StockoutWarningActionRoute(client, orgId, { warningId, action, memberId, traceId }) {
  try {
    const { rows: [warning] } = await client.query("SELECT store_id FROM p1_stockout_warnings WHERE id = $1", [warningId]);
    if (action === "acknowledge") await acknowledgeStockoutWarning(client, orgId, warningId);
    else await resolveStockoutWarning(client, orgId, warningId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_stockout_warnings", entityId: warningId, action: `p1_stockout_warning_${action}d`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p1/demand?store=${warning?.store_id ?? ""}` };
  } catch (err) {
    return p1DemandPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1CreateNegotiationRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const negotiation = await createNegotiation(client, orgId, form.get("supplier_id") ?? "", {
      channel: form.get("channel") ?? "manual",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_negotiations", entityId: negotiation.id, action: "p1_negotiation_created", details: { channel: negotiation.channel }, traceId });
    return { status: 303, redirect: `/admin/p1/negotiations/${negotiation.id}` };
  } catch (err) {
    return p1NegotiationsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

function negotiationTermsFrom(form) {
  const terms = {};
  const target = Number(form.get("target_price_minor"));
  if (Number.isInteger(target) && target >= 0) terms.target_price_minor = target;
  const volume = Number(form.get("volume"));
  if (Number.isInteger(volume) && volume >= 1) terms.volume = volume;
  const discount = Number(form.get("discount_bps"));
  if (Number.isInteger(discount) && discount >= 0) terms.discount_bps = discount;
  return terms;
}

async function p1NegotiationActionRoute(client, orgId, { negotiationId, action, form, memberId, traceId }) {
  try {
    if (action === "propose") {
      await proposeTerms(client, orgId, negotiationId, { actor: "owner", message: (form.get("message") ?? "").trim(), terms: negotiationTermsFrom(form) });
    } else if (action === "counter") {
      await counterTerms(client, orgId, negotiationId, { actor: "owner", message: (form.get("message") ?? "").trim(), terms: negotiationTermsFrom(form) });
    } else if (action === "accept") {
      await acceptNegotiation(client, orgId, negotiationId, { approvedByMemberId: memberId });
    } else if (action === "reject") {
      await rejectNegotiation(client, orgId, negotiationId, { message: "Rejected from the admin." });
    } else if (action === "expire") {
      await expireNegotiation(client, orgId, negotiationId);
    }
    // Audit verbs are mapped explicitly: the `${action}ed` template
    // misspells propose ("proposeed") and expire ("expireed").
    const auditAction = { propose: "p1_negotiation_proposed", counter: "p1_negotiation_countered", accept: "p1_negotiation_accepted", reject: "p1_negotiation_rejected", expire: "p1_negotiation_expired" }[action];
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_negotiations", entityId: negotiationId, action: auditAction, details: {}, traceId });
    return { status: 303, redirect: `/admin/p1/negotiations/${negotiationId}` };
  } catch (err) {
    return p1NegotiationDetailPage(client, orgId, negotiationId, err.message);
  }
}

async function p1CreateCreativeRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const creative = await createCreative(client, orgId, storeId, {
      kind: form.get("kind") ?? "ad",
      name: (form.get("name") ?? "").trim(),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_creatives", entityId: creative.id, action: "p1_creative_created", details: { kind: creative.kind }, traceId });
    return { status: 303, redirect: `/admin/p1/creatives/${creative.id}` };
  } catch (err) {
    return p1CreativesPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1AddCreativeVariantRoute(client, orgId, { creativeId, form, memberId, traceId }) {
  try {
    const variant = await addCreativeVariant(client, orgId, creativeId, {
      name: (form.get("name") ?? "").trim(),
      content: { headline: (form.get("headline") ?? "").trim() || null },
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_creative_variants", entityId: variant.id, action: "p1_creative_variant_added", details: { creativeId }, traceId });
    return { status: 303, redirect: `/admin/p1/creatives/${creativeId}` };
  } catch (err) {
    return p1CreativeDetailPage(client, orgId, creativeId, err.message);
  }
}

async function p1RecordCreativeResultRoute(client, orgId, { creativeId, form, memberId, traceId }) {
  try {
    await recordCreativeResult(client, orgId, form.get("variant_id") ?? "", {
      impressions: Number(form.get("impressions")),
      clicks: Number(form.get("clicks")),
      conversions: Number(form.get("conversions")),
      spendMinor: Number(form.get("spend_minor")),
      periodStart: form.get("period_start") ?? "",
      periodEnd: form.get("period_end") ?? "",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_creative_results", entityId: form.get("variant_id") ?? "", action: "p1_creative_result_recorded", details: { creativeId }, traceId });
    return { status: 303, redirect: `/admin/p1/creatives/${creativeId}` };
  } catch (err) {
    return p1CreativeDetailPage(client, orgId, creativeId, err.message);
  }
}

async function p1CreativeActionRoute(client, orgId, { creativeId, action, memberId, traceId }) {
  try {
    if (action === "approve") await approveCreative(client, orgId, creativeId);
    else if (action === "activate") await activateCreative(client, orgId, creativeId);
    else if (action === "pause") await pauseCreative(client, orgId, creativeId);
    else if (action === "archive") await archiveCreative(client, orgId, creativeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_creatives", entityId: creativeId, action: `p1_creative_${action}d`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p1/creatives/${creativeId}` };
  } catch (err) {
    return p1CreativeDetailPage(client, orgId, creativeId, err.message);
  }
}

async function p1ComputeCohortsRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const cohorts = await computeCohorts(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_clv_cohorts", entityId: storeId, action: "p1_cohorts_computed", details: { cohorts: cohorts.length }, traceId });
    return { status: 303, redirect: `/admin/p1/clv?store=${storeId}` };
  } catch (err) {
    return p1ClvPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1DetectChurnSignalsRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p1StoreOf(client, form, "store_id");
    const signals = await detectChurnSignals(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_churn_signals", entityId: storeId, action: "p1_churn_signals_detected", details: { signals: signals.length }, traceId });
    return { status: 303, redirect: `/admin/p1/clv?store=${storeId}` };
  } catch (err) {
    return p1ClvPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1ChurnSignalActionRoute(client, orgId, { signalId, action, memberId, traceId }) {
  try {
    const { rows: [signal] } = await client.query("SELECT store_id FROM p1_churn_signals WHERE id = $1", [signalId]);
    if (action === "action") await actionChurnSignal(client, orgId, signalId);
    else await dismissChurnSignal(client, orgId, signalId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_churn_signals", entityId: signalId, action: `p1_churn_signal_${action === "action" ? "actioned" : "dismissed"}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p1/clv?store=${signal?.store_id ?? ""}` };
  } catch (err) {
    return p1ClvPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1ScoreStoresRoute(client, orgId, { memberId, traceId }) {
  try {
    const scored = await scoreStores(client, orgId, {});
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_store_scores", entityId: orgId, action: "p1_stores_scored", details: { stores: scored.length }, traceId });
    return { status: 303, redirect: "/admin/p1/cross-store" };
  } catch (err) {
    return p1CrossStorePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1ProposeAllocationRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const allocation = await proposeAllocation(client, orgId, form.get("product_id") ?? "", {
      fromStoreId: form.get("from_store_id") ?? "",
      toStoreId: form.get("to_store_id") ?? "",
      units: Number(form.get("units")),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_allocations", entityId: allocation.id, action: "p1_allocation_proposed", details: { units: allocation.units }, traceId });
    return { status: 303, redirect: "/admin/p1/cross-store" };
  } catch (err) {
    return p1CrossStorePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p1AllocationActionRoute(client, orgId, { allocationId, action, memberId, traceId }) {
  try {
    if (action === "approve") await approveAllocation(client, orgId, allocationId, { approvedByMemberId: memberId });
    else if (action === "reject") await rejectAllocation(client, orgId, allocationId);
    else if (action === "execute") await executeAllocation(client, orgId, allocationId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p1_allocations", entityId: allocationId, action: `p1_allocation_${action}d`, details: {}, traceId });
    return { status: 303, redirect: "/admin/p1/cross-store" };
  } catch (err) {
    return p1CrossStorePage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}


// --- P2 Growth (Enterprise P2: Brand Builder, Supplier Quality, Profit Allocation, Simulation Lab, White-Label SaaS) ---

async function p2StoreOf(client, form, field) {
  const storeId = (form.get(field) ?? "").trim();
  if (!storeId) throw new Error("a store is required");
  const { rows: [row] } = await client.query("SELECT id FROM stores WHERE id = $1", [storeId]);
  if (!row) throw new Error("no such store");
  return storeId;
}

async function p2HubPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [counts] } = await client.query(
    `SELECT
       (SELECT count(*)::int FROM p2_brand_checks WHERE org_id = $1 AND status IN ('open', 'acknowledged')) AS open_checks,
       (SELECT count(*)::int FROM p2_supplier_quality WHERE org_id = $1 AND status = 'suspended') AS suspended_suppliers,
       (SELECT count(*)::int FROM p2_profit_opportunities WHERE org_id = $1 AND status = 'open') AS open_opportunities,
       (SELECT count(*)::int FROM p2_profit_allocations WHERE org_id = $1 AND status = 'proposed') AS proposed_allocations,
       (SELECT count(*)::int FROM p2_lab_scenarios WHERE org_id = $1 AND status = 'active') AS active_scenarios,
       (SELECT count(*)::int FROM p2_tenants WHERE org_id = $1 AND status = 'active') AS active_tenants`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>P2 Growth</h1>
<p>Brand consistency, supplier quality, profit allocation, simulation scenarios and white-label tenants — every number below comes from recorded rows, and every allocation is a plan until the owner approves it.</p>
${table(["Module", "What it does", "Open", ""], [
  ["Brand Builder", "Brand story, theme, locale coverage and competitor positioning checked together; inconsistencies open as fixable items, never silently rewritten", String(counts.open_checks), `<a href="/admin/p2/brand">Open</a>`],
  ["Supplier Quality", "On-time, defect and refund rates from real fulfilments, returns and refunds; below threshold the supplier loses its verified status until reviewed", String(counts.suspended_suppliers), `<a href="/admin/p2/quality">Open</a>`],
  ["Profit Allocation", "The budget distributed by expected value per rupee, bounded by the margin floor and the daily budget; execution records a prediction for the learning loop", String(counts.open_opportunities), `<a href="/admin/p2/profit">Open</a>`],
  ["Simulation Lab", "Named scenarios run on the Twin's shared engine — one simulation system, two uses", String(counts.active_scenarios), `<a href="/admin/p2/lab">Open</a>`],
  ["White-Label SaaS", "Merchant provisioning, per-merchant limits and billing hooks. The engine only — turning it on commercially is a separate decision", String(counts.active_tenants), `<a href="/admin/p2/tenants">Open</a>`],
])}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "P2 Growth", body }) };
}

async function p2BrandPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const checks = storeId ? await listBrandChecks(client, orgId, storeId) : [];
  const coverage = storeId ? await getBrandCoverage(client, orgId, storeId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Brand Builder</h1>
<p>A finding is a finding, never a silent rewrite. Run the checks, fix the underlying fact — a kit, a theme, a translation, a competitor — and the next run closes what cleared. A dismissal stands: the re-check never re-opens it.</p>
<form method="get" action="/admin/p2/brand"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<form method="post" action="/admin/p2/brand/checks"><input type="hidden" name="store_id" value="${storeId}"><button type="submit">Run brand checks</button></form>` : ""}
${coverage.length > 0 ? `<h2>Locale coverage</h2>${table(["Locale", "Subjects", "Translated", "Coverage"], coverage.map((c) => [c.locale, String(c.keys), String(c.translated), c.coverageBps === null ? "unknown" : `${(c.coverageBps / 100).toFixed(1)}%`]))}` : ""}
<h2>Findings</h2>
${checks.length === 0 ? "<p>No findings for this store.</p>" : table(["Kind", "Status", "Detail", "Actions"], checks.map((chk) => [
  chk.kind,
  chk.status,
  escapeHtml(chk.detail?.message ?? JSON.stringify(chk.detail ?? {})),
  chk.status === "open" ? `<form method="post" action="/admin/p2/brand/checks/${chk.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form> <form method="post" action="/admin/p2/brand/checks/${chk.id}/dismiss" style="display:inline"><button type="submit">Dismiss</button></form>` : "",
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Brand Builder", body }) };
}

async function p2QualityPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const suppliers = await listSuppliers(client, orgId);
  const rows = await listSupplierQuality(client, orgId, {});
  const { rows: names } = await client.query("SELECT id, name FROM suppliers WHERE org_id = $1", [orgId]);
  const nameById = new Map(names.map((n) => [n.id, n.name]));
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Supplier Quality</h1>
<p>On-time from fulfilments against the offer's lead time, defects from returns, refunds from succeeded refunds — all attributed to the suppliers who actually fulfilled the order. A metric with no data is unknown, never zero. Below threshold the supplier loses its verified create_order capability until an owner reviews it.</p>
<form method="post" action="/admin/p2/quality/compute"><label>Supplier <select name="supplier_id">${suppliers.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Window (days) <input type="number" name="window_days" value="90" min="1" max="365"></label> <button type="submit">Compute quality</button></form>
<h2>Suppliers</h2>
${rows.length === 0 ? "<p>No quality scores yet — compute one above.</p>" : table(["Supplier", "On-time", "Defect", "Refund", "Delivered", "Status", "Reason", "Review"], rows.map((q) => [
  escapeHtml(nameById.get(q.supplier_id) ?? q.supplier_id),
  q.on_time_bps === null ? "unknown" : `${(q.on_time_bps / 100).toFixed(1)}%`,
  q.defect_bps === null ? "unknown" : `${(q.defect_bps / 100).toFixed(1)}%`,
  q.refund_bps === null ? "unknown" : `${(q.refund_bps / 100).toFixed(1)}%`,
  String(q.delivered_orders),
  q.status,
  escapeHtml(q.suspended_reason ?? ""),
  q.status === "suspended" ? `<form method="post" action="/admin/p2/quality/${q.id}/review"><button type="submit" name="decision" value="reinstate">Reinstate</button> <button type="submit" name="decision" value="keep_suspended">Keep suspended</button></form>` : "",
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Supplier Quality", body }) };
}

async function p2ProfitPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const opportunities = storeId ? await listProfitOpportunities(client, orgId, storeId) : [];
  const allocations = storeId ? await listProfitAllocations(client, orgId, storeId) : [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Profit Allocation</h1>
<p>The budget goes to the highest expected value per rupee first, bounded by the margin floor and the daily budget. An allocation is a recommendation + a plan; the owner approves before anything executes, and execution records a prediction so the learning loop can grade it.</p>
<form method="get" action="/admin/p2/profit"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `
<h2>New opportunity</h2>
<form method="post" action="/admin/p2/profit/opportunities">
<input type="hidden" name="store_id" value="${storeId}">
<label>Source <select name="source_type"><option value="manual">manual</option><option value="demand_forecast">demand_forecast</option><option value="strategy_evaluation">strategy_evaluation</option><option value="creative">creative</option></select></label>
<label>Source id <input name="source_id" placeholder="forecast / evaluation / creative id"></label>
<label>Name <input name="name" placeholder="Festive push"></label>
<label>Expected contribution (minor) <input type="number" name="expected_contribution_minor" min="0"></label>
<label>Required spend (minor) <input type="number" name="required_spend_minor" min="1"></label>
<label><input type="checkbox" name="floor_ok" value="1"> The margin floor holds (required for manual/creative)</label>
<button type="submit">Create opportunity</button></form>
<h2>Build a plan</h2>
<form method="post" action="/admin/p2/profit/plans"><input type="hidden" name="store_id" value="${storeId}">
<label>Available budget (minor) <input type="number" name="available_budget_minor" min="0" required></label>
<label>Daily budget (minor) <input type="number" name="daily_budget_minor" min="0" required></label>
<button type="submit">Build plan</button></form>` : ""}
<h2>Opportunities</h2>
${opportunities.length === 0 ? "<p>No opportunities for this store.</p>" : table(["Name", "Source", "Expected", "Required", "EV / rupee", "Floor", "Status"], opportunities.map((o) => [
  escapeHtml(o.name), o.source_type, String(o.expected_contribution_minor), String(o.required_spend_minor),
  o.ev_bps === null ? "unknown" : `${(o.ev_bps / 100).toFixed(1)}%`, o.floor_status, o.status,
]))}
<h2>Allocations</h2>
${allocations.length === 0 ? "<p>No allocations for this store.</p>" : table(["Opportunity", "Amount", "Expected", "EV / rupee", "Status", "Actions"], allocations.map((a) => [
  escapeHtml(a.opportunity_name ?? a.opportunity_id), String(a.amount_minor), String(a.expected_contribution_minor),
  a.ev_bps === null ? "unknown" : `${(a.ev_bps / 100).toFixed(1)}%`, a.status,
  a.status === "proposed" ? `<form method="post" action="/admin/p2/profit/allocations/${a.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/p2/profit/allocations/${a.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` :
  a.status === "approved" ? `<form method="post" action="/admin/p2/profit/allocations/${a.id}/execute" style="display:inline"><button type="submit">Execute</button></form> <form method="post" action="/admin/p2/profit/allocations/${a.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : "",
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Profit Allocation", body }) };
}

async function p2LabPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const { rows: scenarios } = await client.query(
    `SELECT s.*, sim.status AS sim_status, sim.outputs AS sim_outputs FROM p2_lab_scenarios s
     LEFT JOIN ai_simulations sim ON sim.id = s.last_simulation_id
     WHERE s.org_id = $1 ORDER BY s.created_at DESC`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Simulation Lab</h1>
<p>Named scenarios run on the Twin's shared engine — the Twin simulates the business as it is, the Lab simulates named scenarios against it. One simulation system, two uses. Nothing stochastic, nothing invented; an unknown input makes the output unknown.</p>
<form method="post" action="/admin/p2/lab/scenarios">
<label>Name <input name="name" placeholder="Price 2199" required></label>
<label>Kind <select name="kind"><option value="price_change">price_change</option><option value="budget_change">budget_change</option><option value="what_if">what_if</option><option value="launch">launch</option><option value="new_store">new_store</option></select></label>
<label>Store <select name="store_id"><option value="">All stores</option>${stores.map((st) => `<option value="${st.id}">${escapeHtml(st.name)}</option>`).join("")}</select></label>
<label>Inputs (JSON) <input name="inputs" placeholder='{"priceMinor": 2199, "expectedUnits": 100}'></label>
<button type="submit">Create scenario</button></form>
<h2>Scenarios</h2>
${scenarios.length === 0 ? "<p>No scenarios yet.</p>" : table(["Name", "Kind", "Status", "Last run", "Last result", ""], scenarios.map((s) => [
  escapeHtml(s.name), s.kind, s.status, s.sim_status ?? "never run",
  s.sim_outputs ? escapeHtml(JSON.stringify(s.sim_outputs).slice(0, 200)) : "",
  `<form method="post" action="/admin/p2/lab/scenarios/${s.id}/run" style="display:inline"><button type="submit">Run</button></form>`,
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Simulation Lab", body }) };
}

async function p2TenantsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const tenants = await listTenants(client, orgId);
  const provisioned = await listProvisionedTenants(client, orgId);
  const events = await listBillingEvents(client, orgId, {});
  const limits = {};
  for (const t of tenants) {
    limits[t.id] = {
      stores: await checkTenantLimit(client, orgId, { kind: "stores" }),
      products: await checkTenantLimit(client, orgId, { kind: "products" }),
      orders: await checkTenantLimit(client, orgId, { kind: "orders_month" }),
    };
  }
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>White-Label SaaS</h1>
<p>Provisioning builds a merchant's org, brand, store, theme, brand kit and limits, and records a billing hook. No money moves here — billing events are hooks, not charges. Turning the SaaS on commercially is a separate decision.</p>
<h2>Provision a tenant</h2>
<form method="post" action="/admin/p2/tenants">
<label>Slug <input name="slug" placeholder="acme-store" required></label>
<label>Name <input name="name" placeholder="Acme Store" required></label>
<label>Plan <select name="plan"><option value="starter">starter (1 store, 100 products, 100 orders/mo)</option><option value="growth">growth (5 stores, 1000 products, 1000 orders/mo)</option><option value="scale">scale (25 stores, 10000 products, 10000 orders/mo)</option></select></label>
<label>Primary colour <input name="primary" placeholder="#7c3aed"></label>
<label>Story <input name="story" placeholder="A store on the platform."></label>
<button type="submit">Provision tenant</button></form>
<h2>Tenants in this org</h2>
<h2>Tenants provisioned from here</h2>
${provisioned.length === 0 ? "<p>No tenants provisioned from this org yet.</p>" : table(["Slug", "Plan", "Status"], provisioned.map((t) => [escapeHtml(t.slug), t.plan, t.status]))}
<p>Each tenant lives in its own org and manages its own plan, limits and billing hooks in its own admin — this list is read-only here.</p>
<h2>This org's own tenancy</h2>
${tenants.length === 0 ? "<p>This org is not itself a tenant.</p>" : table(["Slug", "Plan", "Status", "Stores", "Products", "Orders/mo", "Actions"], tenants.map((t) => [
  escapeHtml(t.slug), t.plan, t.status,
  `${limits[t.id].stores.current}/${limits[t.id].stores.limit}`,
  `${limits[t.id].products.current}/${limits[t.id].products.limit}`,
  `${limits[t.id].orders.current}/${limits[t.id].orders.limit}`,
  t.status === "active" ? `<form method="post" action="/admin/p2/tenants/${t.id}/suspend" style="display:inline"><button type="submit">Suspend</button></form> <form method="post" action="/admin/p2/tenants/${t.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` :
  t.status === "suspended" ? `<form method="post" action="/admin/p2/tenants/${t.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : "",
]))}
${tenants.length > 0 ? `<h2>Change plan</h2><form method="post" action="/admin/p2/tenants/${tenants[0].id}/plan"><label>Plan <select name="plan"><option value="starter">starter</option><option value="growth">growth</option><option value="scale">scale</option></select></label> <button type="submit">Change plan</button></form>` : ""}
<h2>Billing hooks</h2>
${events.length === 0 ? "<p>No billing events yet.</p>" : table(["Event", "When", "Payload"], events.map((e) => [e.event, String(e.created_at), escapeHtml(JSON.stringify(e.payload ?? {}))]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "White-Label SaaS", body }) };
}

async function p2RunBrandChecksRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p2StoreOf(client, form, "store_id");
    const result = await runBrandChecks(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_brand_checks", entityId: storeId, action: "p2_brand_checks_run", details: { opened: result.opened.length, closed: result.closed.length }, traceId });
    return { status: 303, redirect: `/admin/p2/brand?store=${storeId}` };
  } catch (err) {
    return p2BrandPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2BrandCheckActionRoute(client, orgId, { checkId, action, memberId, traceId }) {
  try {
    if (action === "acknowledge") await acknowledgeBrandCheck(client, orgId, checkId);
    else if (action === "dismiss") await dismissBrandCheck(client, orgId, checkId);
    else throw new Error(`unknown brand check action: ${action}`);
    const { rows: [row] } = await client.query("SELECT store_id FROM p2_brand_checks WHERE id = $1", [checkId]);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_brand_checks", entityId: checkId, action: `p2_brand_check_${action}d`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p2/brand?store=${row?.store_id ?? ""}` };
  } catch (err) {
    return p2BrandPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2ComputeQualityRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const supplierId = (form.get("supplier_id") ?? "").trim();
    if (!supplierId) throw new Error("a supplier is required");
    const windowDays = Number(form.get("window_days") ?? 90);
    const quality = await computeSupplierQuality(client, orgId, { supplierId, windowDays });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_supplier_quality", entityId: quality.id, action: "p2_supplier_quality_computed", details: { supplierId, status: quality.status }, traceId });
    return { status: 303, redirect: "/admin/p2/quality" };
  } catch (err) {
    return p2QualityPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2ReviewQualityRoute(client, orgId, { qualityId, form, memberId, traceId }) {
  try {
    const decision = form.get("decision") ?? "";
    const reviewed = await reviewSupplierQuality(client, orgId, { qualityId, memberId, decision });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_supplier_quality", entityId: qualityId, action: "p2_supplier_quality_reviewed", details: { decision, status: reviewed.status }, traceId });
    return { status: 303, redirect: "/admin/p2/quality" };
  } catch (err) {
    return p2QualityPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2CreateOpportunityRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p2StoreOf(client, form, "store_id");
    const sourceType = form.get("source_type") ?? "manual";
    const opportunity = await createProfitOpportunity(client, orgId, {
      storeId,
      sourceType,
      sourceId: (form.get("source_id") ?? "").trim() || null,
      name: (form.get("name") ?? "").trim() || null,
      expectedContributionMinor: form.get("expected_contribution_minor") === "" || form.get("expected_contribution_minor") === null ? null : Number(form.get("expected_contribution_minor")),
      requiredSpendMinor: form.get("required_spend_minor") === "" || form.get("required_spend_minor") === null ? null : Number(form.get("required_spend_minor")),
      floorOk: form.get("floor_ok") === "1",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_profit_opportunities", entityId: opportunity.id, action: "p2_profit_opportunity_created", details: { name: opportunity.name, sourceType }, traceId });
    return { status: 303, redirect: `/admin/p2/profit?store=${storeId}` };
  } catch (err) {
    return p2ProfitPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2BuildPlanRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = await p2StoreOf(client, form, "store_id");
    const plan = await buildProfitPlan(client, orgId, {
      storeId,
      availableBudgetMinor: Number(form.get("available_budget_minor")),
      dailyBudgetMinor: Number(form.get("daily_budget_minor")),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_profit_allocations", entityId: storeId, action: "p2_profit_plan_built", details: { budgetMinor: plan.budgetMinor, allocatedMinor: plan.allocatedMinor, allocations: plan.allocations.length, unfunded: plan.unfunded.length }, traceId });
    return { status: 303, redirect: `/admin/p2/profit?store=${storeId}` };
  } catch (err) {
    return p2ProfitPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2AllocationActionRoute(client, orgId, { allocationId, action, memberId, traceId }) {
  try {
    if (action === "approve") await approveProfitAllocation(client, orgId, { allocationId, memberId });
    else if (action === "reject") await rejectProfitAllocation(client, orgId, { allocationId, memberId });
    else if (action === "execute") await executeProfitAllocation(client, orgId, { allocationId });
    else throw new Error(`unknown allocation action: ${action}`);
    const { rows: [row] } = await client.query("SELECT store_id FROM p2_profit_allocations WHERE id = $1", [allocationId]);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_profit_allocations", entityId: allocationId, action: `p2_profit_allocation_${action}d`, details: {}, traceId });
    return { status: 303, redirect: `/admin/p2/profit?store=${row?.store_id ?? ""}` };
  } catch (err) {
    return p2ProfitPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2CreateScenarioRoute(client, orgId, { form, memberId, traceId }) {
  try {
    let inputs = {};
    const raw = (form.get("inputs") ?? "").trim();
    if (raw) {
      try {
        inputs = JSON.parse(raw);
      } catch {
        throw new Error("inputs must be valid JSON");
      }
    }
    const scenario = await createLabScenario(client, orgId, {
      storeId: (form.get("store_id") ?? "").trim() || null,
      name: (form.get("name") ?? "").trim(),
      kind: form.get("kind") ?? "what_if",
      inputs,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_lab_scenarios", entityId: scenario.id, action: "p2_lab_scenario_created", details: { name: scenario.name, kind: scenario.kind }, traceId });
    return { status: 303, redirect: "/admin/p2/lab" };
  } catch (err) {
    return p2LabPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2RunScenarioRoute(client, orgId, { scenarioId, memberId, traceId }) {
  try {
    const { simulation } = await runLabScenario(client, orgId, scenarioId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_lab_scenarios", entityId: scenarioId, action: "p2_lab_scenario_run", details: { simulationId: simulation.id, status: simulation.status }, traceId });
    return { status: 303, redirect: "/admin/p2/lab" };
  } catch (err) {
    return p2LabPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2ProvisionTenantRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const primary = (form.get("primary") ?? "").trim();
    const provisioned = await provisionTenant(client, {
      slug: (form.get("slug") ?? "").trim(),
      name: (form.get("name") ?? "").trim(),
      plan: form.get("plan") ?? "starter",
      palette: primary ? { colors: { primary } } : null,
      story: (form.get("story") ?? "").trim() || null,
      provisionedByOrgId: orgId,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_tenants", entityId: provisioned.tenant.id, action: "p2_tenant_provisioned", details: { slug: provisioned.tenant.slug, plan: provisioned.tenant.plan }, traceId });
    return { status: 303, redirect: "/admin/p2/tenants" };
  } catch (err) {
    return p2TenantsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2TenantPlanRoute(client, orgId, { tenantId, form, memberId, traceId }) {
  try {
    const changed = await changeTenantPlan(client, orgId, { tenantId, plan: form.get("plan") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_tenants", entityId: tenantId, action: "p2_tenant_plan_changed", details: { plan: changed.plan }, traceId });
    return { status: 303, redirect: "/admin/p2/tenants" };
  } catch (err) {
    return p2TenantsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function p2TenantActionRoute(client, orgId, { tenantId, action, memberId, traceId }) {
  try {
    if (action === "suspend") await suspendTenant(client, orgId, { tenantId });
    else if (action === "cancel") await cancelTenant(client, orgId, { tenantId });
    else throw new Error(`unknown tenant action: ${action}`);
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_tenants", entityId: tenantId, action: `p2_tenant_${action}ed`, details: {}, traceId });
    return { status: 303, redirect: "/admin/p2/tenants" };
  } catch (err) {
    return p2TenantsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

// --- Agentic Commerce (UCP + ACP: AI Shopping Gateway, agent checkout, machine-readable catalog, discovery analytics, identity & consent) ---

async function agenticHubPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [counts] } = await client.query(
    `SELECT
       (SELECT count(*)::int FROM agentic_gateway_configs WHERE org_id = $1 AND ucp_enabled) AS ucp_stores,
       (SELECT count(*)::int FROM agentic_gateway_configs WHERE org_id = $1 AND acp_enabled) AS acp_stores,
       (SELECT count(*)::int FROM agentic_agent_sessions WHERE org_id = $1 AND status = 'authorized') AS authorized_sessions,
       (SELECT count(*)::int FROM agentic_checkout_sessions WHERE org_id = $1 AND status = 'active') AS active_checkouts,
       (SELECT count(*)::int FROM agentic_checkout_sessions WHERE org_id = $1 AND status = 'completed') AS completed_checkouts,
       (SELECT count(*)::int FROM agentic_order_webhooks WHERE org_id = $1 AND status = 'pending') AS pending_webhooks,
       (SELECT count(*)::int FROM agentic_discovery_events WHERE org_id = $1 AND created_at >= now() - interval '30 days') AS discovery_30d`,
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Agentic Commerce</h1>
<p>AI agents shop this store through the Universal Commerce Protocol (Google) and the Agentic Commerce Protocol (OpenAI). The gateway serves the real catalog only, an agent is never an owner, and every checkout runs the shared chain with the margin floor, tax and fraud rules intact. "Live on Google/ChatGPT" is claimed only after a real channel enrolment + a real agent order — the code below is the gateway, not the enrolment.</p>
${table(["Module", "What it does", "Count", ""], [
  ["Gateway", "Per-store UCP/ACP switches, the /.well-known/ucp profile and the signing key ref (vault:// only)", `${counts.ucp_stores} UCP / ${counts.acp_stores} ACP stores`, `<a href="/admin/agentic/gateway">Open</a>`],
  ["Agent Sessions", "Agent identity (UCP profile URL / ACP agent id) + explicit customer consent; cancel any session", String(counts.authorized_sessions), `<a href="/admin/agentic/sessions">Open</a>`],
  ["Checkout Sessions", "ACP create/update/retrieve/complete/cancel over the shared checkout; the token is verified against the order's authoritative total", `${counts.active_checkouts} active / ${counts.completed_checkouts} completed`, `<a href="/admin/agentic/checkouts">Open</a>`],
  ["Delegated Tokens", "Single-use, one-merchant, one-amount, short-window payment delegations; only the hash is stored", "", `<a href="/admin/agentic/tokens">Open</a>`],
  ["Order Webhooks", "Signed order webhooks (HMAC-SHA256); delivered by POST, acknowledged explicitly — never fake-sent", String(counts.pending_webhooks), `<a href="/admin/agentic/webhooks">Open</a>`],
  ["Discovery Analytics", "Traffic, checkouts and orders split by AI channel; anonymous traffic stays anonymous", String(counts.discovery_30d), `<a href="/admin/agentic/analytics">Open</a>`],
])}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Agentic Commerce", body }) };
}

async function agenticGatewayPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") ?? "";
  const config = storeId ? await getGatewayConfig(client, orgId, storeId) : null;
  const profile = storeId ? await buildUcpProfile(client, orgId, storeId, { baseUrl: "" }) : null;
  const signingConfigured = !!process.env.AGENTIC_WEBHOOK_SECRET;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>AI Shopping Gateway</h1>
<p>One switch per store per channel. The UCP profile at <code>/.well-known/ucp</code> lists only the services the store enabled; the ACP feed at <code>/acp/feed</code> serves live variants, inventory and pricing from the real catalog. The signing secret is an environment variable, never stored in the database — ${signingConfigured ? "it is configured on this server." : "it is NOT configured on this server, so order webhooks stay pending until it is provisioned."}</p>
<form method="get" action="/admin/agentic/gateway"><label>Store <select name="store"><option value="">Select a store</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${storeId ? `<form method="post" action="/admin/agentic/gateway"><input type="hidden" name="store_id" value="${storeId}">
<label><input type="checkbox" name="ucp_enabled" value="1"${config?.ucp_enabled ? " checked" : ""}> UCP (Google) enabled</label>
<label><input type="checkbox" name="acp_enabled" value="1"${config?.acp_enabled ? " checked" : ""}> ACP (OpenAI) enabled</label>
<label>Signing key ref <input name="signing_key_ref" placeholder="vault://agentic/signing-key" value="${escapeHtml(config?.signing_key_ref ?? "")}"></label>
<button type="submit">Save gateway config</button></form>
<h2>UCP profile preview</h2>
<pre>${escapeHtml(JSON.stringify(profile.profile, null, 2))}</pre>` : ""}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "AI Shopping Gateway", body }) };
}

async function agenticSessionsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const sessions = await listAgentSessions(client, orgId, {});
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Agent Sessions</h1>
<p>Every AI agent that talks to a store. Identity is the agent's profile URL (UCP) or agent id (ACP); authorization needs an explicit customer consent. An agent session never carries owner rights.</p>
${sessions.length === 0 ? "<p>No agent sessions yet.</p>" : table(["Channel", "Agent", "Status", "Customer", "Consent", "Created", "Actions"], sessions.map((s) => [
  s.channel,
  escapeHtml(s.agent_profile_url ?? s.agent_id ?? ""),
  s.status,
  s.customer_id ? escapeHtml(s.customer_id.slice(0, 8)) : "",
  s.consent ? escapeHtml(s.consent.scope ?? "") : "",
  String(s.created_at),
  ["created", "authorized"].includes(s.status) ? `<form method="post" action="/admin/agentic/sessions/${s.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : "",
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Agent Sessions", body }) };
}

async function agenticCheckoutsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const sessions = await listCheckoutSessions(client, orgId, {});
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Agent Checkout Sessions</h1>
<p>ACP checkout sessions over the shared checkout chain. Totals shown are the session estimates — the order carries the authoritative priceCheckout total.</p>
${sessions.length === 0 ? "<p>No agent checkout sessions yet.</p>" : table(["Status", "Currency", "Country", "Lines", "Total (est.)", "Order", "Created", "Actions"], sessions.map((s) => [
  s.status,
  s.currency,
  s.country,
  String((s.lines ?? []).length),
  `${s.total_minor} ${s.currency}`,
  s.order_id ? escapeHtml(s.order_id.slice(0, 8)) : "",
  String(s.created_at),
  s.status === "active" ? `<form method="post" action="/admin/agentic/checkouts/${s.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : "",
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Agent Checkout Sessions", body }) };
}

async function agenticTokensPage(client, orgId, url, error = null, issuedToken = null) {
  const orgName = await getOrgName(client, orgId);
  const tokens = await listDelegatedTokens(client, orgId, {});
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
${issuedToken ? `<p><strong>Delegated token (copy it now — it is shown once and never stored):</strong> <code>${escapeHtml(issuedToken.token)}</code> — max ${issuedToken.maxAmountMinor} ${issuedToken.currency}, expires ${String(issuedToken.expiresAt)}</p>` : ""}
<h1>Delegated Payment Tokens</h1>
<p>Single-use delegations from the verified test provider: one merchant, one max amount, one short window. Only the hash is stored — the raw token is returned once, at issue.</p>
<form method="post" action="/admin/agentic/tokens">
<label>Max amount (minor) <input type="number" name="max_amount_minor" min="1" required></label>
<label>Currency <input name="currency" value="USD" maxlength="3" required></label>
<label>Window (seconds) <input type="number" name="expires_in_seconds" value="900" min="60" max="3600"></label>
<button type="submit">Issue token</button></form>
${tokens.length === 0 ? "<p>No delegated tokens yet.</p>" : table(["Provider", "Max", "Currency", "Status", "Used on order", "Expires", "Actions"], tokens.map((t) => [
  t.provider,
  String(t.max_amount_minor),
  t.currency,
  t.status,
  t.used_order_id ? escapeHtml(t.used_order_id.slice(0, 8)) : "",
  String(t.expires_at),
  t.status === "issued" ? `<form method="post" action="/admin/agentic/tokens/${t.id}/revoke" style="display:inline"><button type="submit">Revoke</button></form>` : "",
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Delegated Payment Tokens", body }) };
}

async function agenticWebhooksPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const webhooks = await listOrderWebhooks(client, orgId, {});
  const { rows: orders } = await client.query(
    "SELECT id, order_number FROM merchant_orders WHERE store_id IN (SELECT id FROM stores WHERE org_id = $1) ORDER BY created_at DESC LIMIT 20",
    [orgId],
  );
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Order Webhooks</h1>
<p>Signed order webhooks (HMAC-SHA256 over canonical JSON). A webhook is recorded pending, delivered by POST to the agent's delivery URL, and acknowledged explicitly — no delivery URL means it stays pending, never fake-sent.</p>
<form method="post" action="/admin/agentic/webhooks">
<label>Order <select name="order_id">${orders.map((o) => `<option value="${o.id}">${escapeHtml(o.order_number)}</option>`).join("")}</select></label>
<label>Event <select name="event"><option value="order.created">order.created</option><option value="order.paid">order.paid</option><option value="order.cancelled">order.cancelled</option></select></label>
<button type="submit">Emit webhook</button></form>
${webhooks.length === 0 ? "<p>No order webhooks yet.</p>" : table(["Event", "Order", "Status", "Delivery", "Created", "Actions"], webhooks.map((w) => [
  w.event,
  escapeHtml(w.payload?.orderNumber ?? w.order_id.slice(0, 8)),
  w.status,
  w.delivery_status === null || w.delivery_status === undefined ? "" : String(w.delivery_status),
  String(w.created_at),
  `${(w.status === "pending" || w.status === "failed") ? `<form method="post" action="/admin/agentic/webhooks/${w.id}/deliver" style="display:inline"><button type="submit">Deliver</button></form> ` : ""}${w.status === "sent" ? `<form method="post" action="/admin/agentic/webhooks/${w.id}/acknowledge" style="display:inline"><button type="submit">Acknowledge</button></form>` : ""}`,
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Order Webhooks", body }) };
}

async function agenticAnalyticsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const analytics = await getDiscoveryAnalytics(client, orgId, { days: 30 });
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>AI Discovery Analytics</h1>
<p>Traffic, checkouts and orders split by AI channel over the last 30 days. Conversion is orders over checkout starts per channel — null when a channel started no checkout, never zero. Anonymous traffic is reported separately and never attributed to an agent.</p>
${analytics.byChannel.length === 0 ? "<p>No discovery events yet.</p>" : table(["Channel", "Profile fetches", "Feed fetches", "Catalog queries", "Checkouts started", "Orders placed", "Conversion"], analytics.byChannel.map((c) => [
  c.channel,
  String(c.events.profile_fetch ?? 0),
  String(c.events.feed_fetch ?? 0),
  String(c.events.catalog_query ?? 0),
  String(c.checkoutStarted),
  String(c.ordersPlaced),
  c.conversionBps === null ? "—" : `${(c.conversionBps / 100).toFixed(2)}%`,
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "AI Discovery Analytics", body }) };
}

async function agenticGatewayRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = (form.get("store_id") ?? "").trim();
    if (!storeId) throw new Error("a store is required");
    const signingKeyRef = (form.get("signing_key_ref") ?? "").trim() || null;
    const config = await setGatewayConfig(client, orgId, storeId, {
      ucpEnabled: form.get("ucp_enabled") === "1",
      acpEnabled: form.get("acp_enabled") === "1",
      signingKeyRef,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_gateway_configs", entityId: config.id, action: "agentic_gateway_configured", details: { storeId, ucpEnabled: config.ucp_enabled, acpEnabled: config.acp_enabled }, traceId });
    return { status: 303, redirect: `/admin/agentic/gateway?store=${storeId}` };
  } catch (err) {
    return agenticGatewayPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticSessionCancelRoute(client, orgId, { sessionId, memberId, traceId }) {
  try {
    await cancelAgentSession(client, orgId, { sessionId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_agent_sessions", entityId: sessionId, action: "agentic_agent_session_cancelled", details: {}, traceId });
    return { status: 303, redirect: "/admin/agentic/sessions" };
  } catch (err) {
    return agenticSessionsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticCheckoutCancelRoute(client, orgId, { sessionId, memberId, traceId }) {
  try {
    await cancelCheckoutSession(client, orgId, { sessionId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_checkout_sessions", entityId: sessionId, action: "agentic_checkout_session_cancelled", details: {}, traceId });
    return { status: 303, redirect: "/admin/agentic/checkouts" };
  } catch (err) {
    return agenticCheckoutsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticIssueTokenRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const maxAmountMinor = Number(form.get("max_amount_minor"));
    const currency = (form.get("currency") ?? "USD").trim().toUpperCase();
    const expiresInSeconds = Number(form.get("expires_in_seconds") ?? 900);
    const issued = await issueDelegatedToken(client, orgId, { provider: "test", maxAmountMinor, currency, expiresInSeconds });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_delegated_tokens", entityId: issued.tokenId, action: "agentic_delegated_token_issued", details: { maxAmountMinor, currency }, traceId });
    return agenticTokensPage(client, orgId, { searchParams: new URLSearchParams() }, null, issued);
  } catch (err) {
    return agenticTokensPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticRevokeTokenRoute(client, orgId, { tokenId, memberId, traceId }) {
  try {
    await revokeDelegatedToken(client, orgId, { tokenId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_delegated_tokens", entityId: tokenId, action: "agentic_delegated_token_revoked", details: {}, traceId });
    return { status: 303, redirect: "/admin/agentic/tokens" };
  } catch (err) {
    return agenticTokensPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticEmitWebhookRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const orderId = (form.get("order_id") ?? "").trim();
    const event = form.get("event") ?? "order.created";
    if (!orderId) throw new Error("an order is required");
    const webhook = await adminEmitOrderWebhook(client, orgId, { orderId, event, agentSessionId: null });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_order_webhooks", entityId: webhook.id, action: "agentic_order_webhook_emitted", details: { orderId, event }, traceId });
    return { status: 303, redirect: "/admin/agentic/webhooks" };
  } catch (err) {
    return agenticWebhooksPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticWebhookDeliverRoute(client, orgId, { webhookId, memberId, traceId }) {
  try {
    await deliverOrderWebhook(client, orgId, { webhookId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_order_webhooks", entityId: webhookId, action: "agentic_order_webhook_delivered", details: {}, traceId });
    return { status: 303, redirect: "/admin/agentic/webhooks" };
  } catch (err) {
    return agenticWebhooksPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function agenticWebhookAcknowledgeRoute(client, orgId, { webhookId, memberId, traceId }) {
  try {
    await acknowledgeWebhook(client, orgId, { webhookId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "agentic_order_webhooks", entityId: webhookId, action: "agentic_order_webhook_acknowledged", details: {}, traceId });
    return { status: 303, redirect: "/admin/agentic/webhooks" };
  } catch (err) {
    return agenticWebhooksPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function strategyPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND e.store_id = $${args.length}`;
  }
  const { rows: evaluations } = await client.query(
    `SELECT e.*, p.name AS product_name,
       (SELECT s.expected_contribution_minor FROM strategy_model_scores s
         WHERE s.evaluation_id = e.id AND s.model = e.recommended_model LIMIT 1) AS recommended_contribution
       FROM strategy_evaluations e JOIN products p ON p.id = e.product_id
      WHERE 1 = 1${where} ORDER BY e.created_at DESC LIMIT 50`,
    args,
  );
  const flags = storeId ? await getStrategyModelFlags(client, orgId, storeId) : null;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>AI Commerce Strategy Engine</h1>
<p>One question per product &times; market: which selling model makes the most money here, and what blocks the others? Every input is real — landed cost from the primary offer plus freight, tax and PSP fees; CAC from campaign spend &divide; paid units over the last 30 days. An unknown input counts as 0 and is named, never silently zero. The recommendation is a plan, not an action. Accuracy is graded by the Self-Evaluation Engine against what actually sold.</p>
<form method="get" action="/admin/strategy"><label>Store <select name="store"><option value="">All stores</option>${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
<h2>Evaluate a product</h2>
<form method="post" action="/admin/strategy"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Variant SKU <input name="variant_sku" required></label> <label>Country <input name="country" value="US" maxlength="2" required></label> <button type="submit">Evaluate</button></form>
<h2>Evaluations</h2>
${table(["Product", "Market", "Recommended", "Contribution", "Status", ""], evaluations.map((e) => [escapeHtml(e.product_name), escapeHtml(e.country), e.recommended_model ? escapeHtml(STRATEGY_MODEL_LABELS[e.recommended_model] ?? e.recommended_model) : "—", e.recommended_contribution === null || e.recommended_contribution === undefined ? "—" : String(e.recommended_contribution), escapeHtml(e.status), `<a href="/admin/strategy/${e.id}">Open</a>`]))}
${flags ? `<h2>Selling-model flags</h2>
<p>A model is on unless flagged off for this store. A flagged-off model never ranks.</p>
${table(["Model", "Enabled", ""], STRATEGY_MODELS.map((m) => [escapeHtml(STRATEGY_MODEL_LABELS[m]), flags[m] ? "on" : "off", `<form method="post" action="/admin/strategy/flags" style="display:inline"><input type="hidden" name="store_id" value="${storeId}"><input type="hidden" name="model" value="${m}"><input type="hidden" name="enabled" value="${flags[m] ? "false" : "true"}"><button type="submit">${flags[m] ? "Switch off" : "Switch on"}</button></form>`]))}` : `<p>Select a store to manage its selling-model flags.</p>`}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Strategy", body }) };
}

async function strategyDetailPage(client, orgId, evaluationId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const { evaluation, scores } = await getStrategyEvaluation(client, orgId, evaluationId);
  const { rows: [product] } = await client.query("SELECT name FROM products WHERE id = $1", [evaluation.product_id]);
  let prediction = null;
  if (evaluation.prediction_id) {
    const { rows: [p] } = await client.query("SELECT * FROM ai_predictions WHERE id = $1", [evaluation.prediction_id]);
    prediction = p ?? null;
  }
  const inputs = evaluation.inputs ?? {};
  const unknowns = evaluation.unknowns ?? [];
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Strategy: ${escapeHtml(product?.name ?? "product")} — ${escapeHtml(evaluation.country)}</h1>
<p>Status: ${escapeHtml(evaluation.status)}${evaluation.graded_at ? ` (graded ${escapeHtml(String(evaluation.graded_at).slice(0, 10))})` : ""}. Recommended: <strong>${evaluation.recommended_model ? escapeHtml(STRATEGY_MODEL_LABELS[evaluation.recommended_model] ?? evaluation.recommended_model) : "none"}</strong> — ${escapeHtml(evaluation.recommendation_reason ?? "")}.</p>
<h2>Inputs (real numbers only)</h2>
${table(["Input", "Minor"], [
  ["Variant SKU", escapeHtml(inputs.variantSku ?? "—")],
  ["Store price", String(inputs.priceMinor ?? "—")],
  ["Primary offer cost", inputs.costMinor === null || inputs.costMinor === undefined ? "unknown" : String(inputs.costMinor)],
  ["Freight", inputs.freightMinor === null || inputs.freightMinor === undefined ? "unknown" : String(inputs.freightMinor)],
  ["Tax", inputs.taxMinor === null || inputs.taxMinor === undefined ? "unknown" : String(inputs.taxMinor)],
  ["PSP fee (per unit)", inputs.pspFeeMinor === null || inputs.pspFeeMinor === undefined ? "unknown" : String(inputs.pspFeeMinor)],
  ["Landed cost", String(inputs.landedCostMinor ?? "—")],
  ["CAC (per unit, 30d)", inputs.cacMinor === null || inputs.cacMinor === undefined ? "unknown" : String(inputs.cacMinor)],
  ["Available stock", String(inputs.stock ?? "—")],
])}
${unknowns.length > 0 ? `<p>Unknown inputs (counted as 0 in the arithmetic, so the numbers are a lower bound): ${unknowns.map((u) => escapeHtml(u)).join(", ")}.</p>` : `<p>All inputs known.</p>`}
<h2>Ranked models</h2>
${table(["Rank", "Model", "Applicable", "Contribution / unit", "Order total", "Typical qty", "Binding constraint"], scores.map((s) => [s.rank === null ? "—" : String(s.rank), escapeHtml(STRATEGY_MODEL_LABELS[s.model] ?? s.model), s.applicable ? "yes" : "no", s.expected_contribution_minor === null ? "—" : String(s.expected_contribution_minor), s.expected_order_total_minor === null ? "—" : String(s.expected_order_total_minor), s.typical_quantity === null ? "—" : String(s.typical_quantity), s.binding_constraint ? escapeHtml(s.binding_constraint) : "—"]))}
${evaluation.status === "computed" ? `<form method="post" action="/admin/strategy/${evaluation.id}/grade"><button type="submit">Grade against actual sales</button></form>` : ""}
${prediction ? `<h2>Self-Evaluation grade</h2>
${table(["Predicted", "Actual", "Hit", "Relative error"], [[String(prediction.predicted_value?.value ?? "—"), prediction.actual_value ? String(prediction.actual_value?.value ?? "—") : "not yet graded", prediction.accuracy ? (prediction.accuracy.hit ? "yes" : "no") : "—", prediction.accuracy?.relError === null || prediction.accuracy?.relError === undefined ? "—" : String(Math.round(prediction.accuracy.relError * 1000) / 10) + "%"]])}` : ""}
<p><a href="/admin/strategy">Back to Strategy</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Strategy", body }) };
}

async function evaluateStrategyRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const sku = (form.get("variant_sku") ?? "").trim();
    const country = (form.get("country") ?? "US").trim().toUpperCase();
    const { rows: [variant] } = await client.query(
      `SELECT v.product_id FROM product_variants v JOIN products p ON p.id = v.product_id
        WHERE p.store_id = $1 AND v.sku = $2 LIMIT 1`,
      [storeId, sku],
    );
    if (!variant) throw new Error(`no variant with SKU ${sku} in this store`);
    const result = await evaluateProductMarket(client, orgId, { storeId, productId: variant.product_id, country });
    await writeAdminAudit(client, { orgId, memberId, entityType: "strategy_evaluations", entityId: result.evaluation.id, action: "strategy_evaluated", details: { productId: variant.product_id, country, recommended: result.recommended }, traceId });
    return { status: 303, redirect: `/admin/strategy/${result.evaluation.id}` };
  } catch (err) {
    return strategyPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function gradeStrategyRoute(client, orgId, { evaluationId, memberId, traceId }) {
  try {
    const result = await gradeStrategyEvaluation(client, orgId, { evaluationId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "strategy_evaluations", entityId: evaluationId, action: "strategy_graded", details: { graded: result.graded, realisedMinor: result.realisedMinor ?? null }, traceId });
    return { status: 303, redirect: `/admin/strategy/${evaluationId}` };
  } catch (err) {
    return strategyDetailPage(client, orgId, evaluationId, err.message);
  }
}

async function setStrategyFlagRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const model = form.get("model") ?? "";
    const enabled = form.get("enabled") === "true";
    await setStrategyModelFlag(client, orgId, { storeId, model, enabled });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_flags", entityId: storeId, action: "strategy_flag_set", details: { model, enabled }, traceId });
    return { status: 303, redirect: `/admin/strategy?store=${storeId}` };
  } catch (err) {
    return strategyPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function applyPriceRulesRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const changes = await applyPriceRules(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "d2c_price_rules", entityId: storeId, action: "d2c_price_rules_applied", details: { storeId, changes: changes.length }, traceId });
    return { status: 303, redirect: `/admin/d2c?store=${storeId}` };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createD2cExperimentRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const exp = await createD2cExperiment(client, orgId, {
      storeId,
      name: form.get("name") ?? "",
      hypothesis: form.get("hypothesis") ?? "",
      kind: form.get("kind") ?? "price",
      variantA: { priceMinor: Number(form.get("variant_a_price") ?? 0) },
      variantB: { priceMinor: Number(form.get("variant_b_price") ?? 0) },
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_experiment", entityId: exp.id, action: "d2c_experiment_created", details: { name: exp.name, kind: form.get("kind") }, traceId });
    return { status: 303, redirect: `/admin/d2c?store=${storeId}` };
  } catch (err) {
    return d2cPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function createPromotionRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const storeId = form.get("store_id") ?? "";
    const kind = form.get("kind") ?? "percentage_discount";
    const scope = form.get("scope") ?? "cart";
    let targetId = null;
    if (scope === "product") {
      const slug = form.get("product_slug") ?? "";
      const { rows: [product] } = await client.query("SELECT id FROM products WHERE slug = $1 AND store_id = $2", [slug, storeId]);
      if (!product) throw new Error(`no product with slug ${slug} in this store`);
      targetId = product.id;
    }
    const rule = { scope, targetId };
    if (kind === "percentage_discount") rule.discountBps = Number(form.get("discount_bps") ?? 0);
    if (kind === "fixed_discount") rule.discountMinor = Number(form.get("discount_minor") ?? 0);
    if (kind === "threshold_discount") rule.discountBps = Number(form.get("discount_bps") ?? 0);
    if (kind === "buy_x_get_y") {
      rule.buyQty = Number(form.get("buy_qty") ?? 0);
      rule.getQty = Number(form.get("get_qty") ?? 0);
      rule.getDiscountBps = Number(form.get("get_discount_bps") ?? 10000);
    }
    const { rows: [storeRow] } = await client.query("SELECT default_currency FROM stores WHERE id = $1", [storeId]);
    const { promotion } = await createPromotion(client, orgId, {
      storeId,
      code: form.get("code") || null,
      name: form.get("name") ?? "",
      kind,
      currency: storeRow.default_currency,
      minSubtotalMinor: form.get("min_subtotal_minor") ? Number(form.get("min_subtotal_minor")) : null,
      rules: [rule],
    });
    await activatePromotion(client, orgId, promotion.id);
    await writeAdminAudit(client, { orgId, memberId, entityType: "promotion", entityId: promotion.id, action: "promotion_created", details: { name: promotion.name, kind: promotion.kind }, traceId });
    return { status: 303, redirect: "/admin/promotions" };
  } catch (err) {
    return promotionsPage(client, orgId, { searchParams: new URLSearchParams() });
  }
}

async function promotionsPage(client, orgId, url, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND p.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT p.code, p.name, p.kind, p.status, p.starts_at, p.ends_at, s.name AS store_name
       FROM promotions p JOIN stores s ON s.id = p.store_id
      WHERE 1 = 1${where} ORDER BY s.name, p.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${error ? `<p class="muted">${escapeHtml(error)}</p>` : ""}
<h2>Create a promotion</h2>
<p>Bundle-price promotions are created by approving a bundle on the D2C page — the set price must be identical on every member.</p>
<form method="post" action="/admin/promotions"><label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}"${st.id === storeId ? " selected" : ""}>${escapeHtml(st.name)}</option>`).join("")}</select></label> <label>Name <input name="name" required></label> <label>Code (optional) <input name="code"></label> <label>Kind <select name="kind"><option value="percentage_discount">percentage</option><option value="fixed_discount">fixed amount</option><option value="threshold_discount">threshold</option><option value="buy_x_get_y">buy X get Y (BOGO)</option></select></label> <label>Scope <select name="scope"><option value="cart">whole cart</option><option value="product">one product</option></select></label> <label>Product slug (product scope) <input name="product_slug"></label> <label>Discount (bps) <input name="discount_bps" type="number" min="0" max="10000"></label> <label>Discount (minor) <input name="discount_minor" type="number" min="0"></label> <label>Min subtotal (minor) <input name="min_subtotal_minor" type="number" min="0"></label> <label>Buy qty <input name="buy_qty" type="number" min="1"></label> <label>Get qty <input name="get_qty" type="number" min="1"></label> <label>Get discount (bps) <input name="get_discount_bps" type="number" min="0" max="10000" value="10000"></label> <button type="submit">Create + activate</button></form>
${table(
  ["Code", "Name", "Kind", "Status", "Store", "Window"],
  rows.map((p) => [
    escapeHtml(p.code ?? "(automatic)"),
    escapeHtml(p.name),
    escapeHtml(p.kind),
    escapeHtml(p.status),
    escapeHtml(p.store_name),
    `${p.starts_at ? new Date(p.starts_at).toISOString().slice(0, 10) : "—"} → ${p.ends_at ? new Date(p.ends_at).toISOString().slice(0, 10) : "—"}`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Discounts", body }) };
}

async function themePage(client, orgId, memberId, url, form, traceId) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Theme", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = url.searchParams.get("store") || stores[0].id;
  const { rows: [store] } = await client.query("SELECT id, slug, name FROM stores WHERE id = $1", [storeId]);
  if (!store) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Store not found", body: "<p>This store does not exist in your org.</p>" }) };
  }
  const theme = await getActiveTheme(client, orgId, store.id);
  const current = resolveTokens(theme);
  let error = null;
  let display = current;
  const saved = url.searchParams.get("saved") === "1";
  // A POST saves the theme: submitted fields merge over the current
  // resolved tokens (blank = keep), the merge is validated by the
  // same Zod schema the renderer trusts, and only a valid merge is
  // stored. A store with no theme row yet gets its 'Default' theme
  // created here. The save is audited; the live store renders the
  // new tokens immediately (preview link below).
  if (form) {
    const pick = (name, fallback) => {
      const v = (form.get(name) ?? "").trim();
      return v === "" ? fallback : v;
    };
    const merged = {
      colors: {
        background: pick("color_background", current.colors.background),
        surface: pick("color_surface", current.colors.surface),
        text: pick("color_text", current.colors.text),
        muted: pick("color_muted", current.colors.muted),
        primary: pick("color_primary", current.colors.primary),
        accent: pick("color_accent", current.colors.accent),
      },
      fonts: {
        body: pick("font_body", current.fonts.body),
        heading: pick("font_heading", current.fonts.heading),
      },
      spacing: {
        radius: pick("spacing_radius", current.spacing.radius),
        containerMaxWidth: Number(pick("spacing_containerMaxWidth", String(current.spacing.containerMaxWidth))),
      },
    };
    const parsed = themeTokensSchema.safeParse(merged);
    if (!parsed.success) {
      error = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      // Show the submitted values back so the owner sees what failed.
      display = merged;
    } else {
      let themeId = theme?.id ?? null;
      if (!themeId) {
        const { rows: [created] } = await client.query(
          "INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, 'Default', $3::jsonb, true) RETURNING id",
          [orgId, store.id, JSON.stringify(parsed.data)],
        );
        themeId = created.id;
      } else {
        await client.query("UPDATE themes SET tokens = $1::jsonb, updated_at = now() WHERE id = $2", [
          JSON.stringify(parsed.data),
          themeId,
        ]);
      }
      await writeAdminAudit(client, {
        orgId,
        memberId,
        entityType: "theme",
        entityId: themeId,
        action: "theme_updated",
        details: { store_id: store.id },
        traceId,
      });
      return { status: 303, redirect: `/admin/theme?store=${store.id}&saved=1` };
    }
  }
  const shown = display;
  // One text input per color (a color picker + a text input under
  // the same name would make the submitted value ambiguous — the
  // form reader takes the first value it sees).
  const colorField = (name, label, value) =>
    `<label>${escapeHtml(label)} <input type="text" name="${name}" value="${escapeHtml(value)}" size="10"></label>`;
  const body = `
${saved ? "<p><strong>Saved.</strong> The live store uses these tokens now.</p>" : ""}
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
${storeFilter(stores, storeId)}
<form method="post" action="/admin/theme?store=${store.id}">
<h3>Colors</h3>
<p>${colorField("color_background", "Background", shown.colors.background)}</p>
<p>${colorField("color_surface", "Surface", shown.colors.surface)}</p>
<p>${colorField("color_text", "Text", shown.colors.text)}</p>
<p>${colorField("color_muted", "Muted", shown.colors.muted)}</p>
<p>${colorField("color_primary", "Primary", shown.colors.primary)}</p>
<p>${colorField("color_accent", "Accent", shown.colors.accent)}</p>
<h3>Fonts</h3>
<p><label>Body <input type="text" name="font_body" value="${escapeHtml(shown.fonts.body)}" size="40"></label></p>
<p><label>Heading <input type="text" name="font_heading" value="${escapeHtml(shown.fonts.heading)}" size="40"></label></p>
<h3>Spacing</h3>
<p><label>Corner radius <select name="spacing_radius">${["0px", "4px", "8px", "12px", "16px"].map((r) => `<option value="${r}"${r === shown.spacing.radius ? " selected" : ""}>${r}</option>`).join("")}</select></label></p>
<p><label>Content width (px) <input type="number" name="spacing_containerMaxWidth" value="${shown.spacing.containerMaxWidth}" min="480" max="1920" step="1"></label></p>
<p><button type="submit">Save theme</button></p>
</form>
<p><a href="/preview/${store.id}">Preview this store</a> — the preview renders with the saved tokens.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Theme — ${store.name}`, body }) };
}

async function postsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND p.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT p.id, p.slug, p.title, p.status, p.published_at, s.name AS store_name
       FROM posts p JOIN stores s ON s.id = p.store_id
      WHERE 1 = 1${where} ORDER BY s.name, p.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
<p><a href="/admin/posts/new${storeId ? `?store=${storeId}` : ""}">New post</a></p>
${table(
  ["Title", "Store", "Status", "Published", ""],
  rows.map((p) => [
    escapeHtml(p.title),
    escapeHtml(p.store_name),
    escapeHtml(p.status),
    p.published_at ? escapeHtml(new Date(p.published_at).toISOString().slice(0, 10)) : "—",
    p.status === "draft"
      ? `<form method="post" action="/admin/posts/${p.id}/publish"><button type="submit">Publish</button></form>`
      : p.status === "published"
        ? `<form method="post" action="/admin/posts/${p.id}/unpublish"><button type="submit">Unpublish</button></form> <form method="post" action="/admin/posts/${p.id}/archive"><button type="submit">Archive</button></form>`
        : "",
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Blog", body }) };
}

function newPostForm({ orgName, stores, storeId, error = null, values = {} }) {
  const body = `
${error ? `<p><strong>Not saved:</strong> ${escapeHtml(error)}</p>` : ""}
<form method="post" action="/admin/posts">
<p><label>Store <select name="store_id">${stores.map((s) => `<option value="${s.id}"${s.id === storeId ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("")}</select></label></p>
<p><label>Slug (lowercase kebab) <input type="text" name="slug" value="${escapeHtml(values.slug ?? "")}" size="40"></label></p>
<p><label>Title <input type="text" name="title" value="${escapeHtml(values.title ?? "")}" size="60"></label></p>
<p><label for="post-body">Body</label><br><textarea id="post-body" name="body" rows="12" cols="80">${escapeHtml(values.body ?? "")}</textarea></p>
<p><button type="submit">Create draft</button></p>
</form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "New post", body }) };
}

async function createPostRoute(client, orgId, memberId, url, form, traceId) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "New post", body: "<p>No store yet — create one first.</p>" }) };
  }
  const storeId = (form.get("store_id") ?? "").trim() || stores[0].id;
  const values = {
    slug: (form.get("slug") ?? "").trim(),
    title: (form.get("title") ?? "").trim(),
    body: (form.get("body") ?? "").trim(),
  };
  const { rows: [store] } = await client.query("SELECT id, name FROM stores WHERE id = $1", [storeId]);
  if (!store) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Store not found", body: "<p>This store does not exist in your org.</p>" }) };
  }
  try {
    const post = await createPost(client, orgId, store.id, values);
    await writeAdminAudit(client, {
      orgId,
      memberId,
      entityType: "post",
      entityId: post.id,
      action: "post_created",
      details: { store_id: store.id, slug: post.slug },
      traceId,
    });
    return { status: 303, redirect: `/admin/posts?store=${store.id}` };
  } catch (err) {
    // A bad slug/title/body fails Zod; a taken slug fails the
    // store-scoped UNIQUE. Both come back as plain language on
    // the form — nothing is saved half-way.
    const message =
      err?.code === "23505"
        ? "a post with this slug already exists in this store"
        : err?.issues
          ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
          : "could not save this post";
    return newPostForm({ orgName, stores, storeId: store.id, error: message, values });
  }
}

async function transitionPostRoute(client, orgId, memberId, postId, toStatus, traceId) {
  const orgName = await getOrgName(client, orgId);
  const post = await transitionPost(client, postId, toStatus);
  if (!post) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This post does not exist, or cannot move to that state.</p>" }) };
  }
  const { rows: [row] } = await client.query("SELECT store_id FROM posts WHERE id = $1", [postId]);
  await writeAdminAudit(client, {
    orgId,
    memberId,
    entityType: "post",
    entityId: postId,
    action: `post_${toStatus === "published" ? "published" : toStatus === "draft" ? "unpublished" : "archived"}`,
    details: { store_id: row.store_id, slug: post.slug },
    traceId,
  });
  return { status: 303, redirect: `/admin/posts?store=${row.store_id}` };
}

async function reviewsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND r.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT r.id, r.rating, r.title, r.body, r.status, r.created_at, p.name AS product_name, s.name AS store_name, c.email AS customer_email
       FROM reviews r
       JOIN products p ON p.id = r.product_id
       JOIN stores s ON s.id = r.store_id
       JOIN customers c ON c.id = r.customer_id
      WHERE 1 = 1${where}
      ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, r.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Product", "Store", "Customer", "Rating", "Review", "Status", ""],
  rows.map((r) => [
    escapeHtml(r.product_name),
    escapeHtml(r.store_name),
    escapeHtml(r.customer_email),
    `${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}`,
    `${r.title ? `<strong>${escapeHtml(r.title)}</strong> ` : ""}${escapeHtml(r.body)}`,
    escapeHtml(r.status),
    r.status === "pending"
      ? `<form method="post" action="/admin/reviews/${r.id}/approve"><button type="submit">Approve</button></form> <form method="post" action="/admin/reviews/${r.id}/reject"><button type="submit">Reject</button></form>`
      : r.status === "approved"
        ? `<form method="post" action="/admin/reviews/${r.id}/reject"><button type="submit">Reject</button></form>`
        : "",
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Reviews", body }) };
}

async function transitionReviewRoute(client, orgId, memberId, reviewId, toStatus, traceId) {
  const orgName = await getOrgName(client, orgId);
  const review = await transitionReview(client, reviewId, toStatus);
  if (!review) {
    return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This review does not exist, or cannot move to that state.</p>" }) };
  }
  const { rows: [row] } = await client.query("SELECT store_id FROM reviews WHERE id = $1", [reviewId]);
  await writeAdminAudit(client, {
    orgId,
    memberId,
    entityType: "review",
    entityId: reviewId,
    action: `review_${toStatus === "approved" ? "approved" : "rejected"}`,
    details: { store_id: row.store_id, product_id: review.product_id },
    traceId,
  });
  return { status: 303, redirect: `/admin/reviews?store=${row.store_id}` };
}

/**
 * Handle one admin request. The caller has already proved the org
 * (owner session cookie) and opened an org-scoped transaction.
 * Reads are GET; writes are POST /admin/theme, /admin/posts* and
 * /admin/reviews*. Anything else is the same generic 404 as a
 * missing session.
 */

// ---- catalog imports (Master Spec v1.1 §35) ----
// Upload → dry-run → owner review (before/after diff + margin
// guardrails) → commit → rollback. The wizard never claims a
// feature that is not built: sheets with no backing table are
// reported as skipped, never faked as applied.

async function importsPage(client, orgId) {
  const orgName = await getOrgName(client, orgId);
  const jobs = await listImportJobs(client, orgId, { limit: 20 });
  const body = `<p><a href="/admin/imports/new">Upload a catalog file</a> · <a href="/admin/imports/templates?format=xlsx">Download the .xlsx template</a> · <a href="/admin/imports/templates?format=csv">Download the .csv template</a> · <a href="/admin/exports/catalog?format=xlsx">Export the catalog (.xlsx)</a> · <a href="/admin/exports/catalog?format=csv">Export the catalog (.csv, Products only)</a></p>
<p>Imports are store-scoped. A file is validated first (dry-run): nothing is written until you review the counts and commit. Images are stored and the storefront gallery renders them in the §36 delight build.</p>` +
    table(["Job", "Kind", "Status", "File", "Created"], jobs.map((j) => [
      `<a href="/admin/imports/${j.id}">${escapeHtml(j.id.slice(0, 8))}</a>`,
      escapeHtml(j.kind), escapeHtml(j.status), escapeHtml(j.filename),
      escapeHtml(new Date(j.created_at).toISOString().slice(0, 19).replace("T", " ")),
    ]));
  return { status: 200, html: renderAdminPage({ orgName, title: "Catalog imports", body }) };
}

async function importUploadPage(client, orgId, error = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  if (stores.length === 0) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Upload a catalog file", body: "<p>No store yet — create one first.</p>" }) };
  }
  const kindOptions = IMPORT_KINDS.map((k) => `<option value="${k}">${k}</option>`).join("");
  const sheetOptions = Object.keys(CATALOG_SHEETS).filter((n) => n !== "ReadMe").map((n) => `<option value="${n}">${n}</option>`).join("");
  const body = `${error ? `<p><strong>${escapeHtml(error)}</strong></p>` : ""}
<form method="post" action="/admin/imports/upload" enctype="multipart/form-data">
<label>Store <select name="store_id">${stores.map((st) => `<option value="${st.id}">${escapeHtml(st.name)} (${escapeHtml(st.default_currency)})</option>`).join("")}</select></label><br>
<label>Import kind <select name="kind">${kindOptions}</select></label><br>
<label>File (.xlsx or .csv, max 25 MB) <input type="file" name="file" accept=".xlsx,.csv" required></label><br>
<label>If this is a CSV, which sheet is it? <select name="csv_sheet">${sheetOptions}</select></label><br>
<label><input type="checkbox" name="blank_means_clear" value="on"> Blank cells clear the value (default: blank means unchanged)</label><br>
<button type="submit">Upload and validate</button>
</form>
<p>Templates: <a href="/admin/imports/templates?format=xlsx">catalog-template.xlsx</a> · <a href="/admin/imports/templates?format=csv">catalog-template.csv</a></p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Upload a catalog file", body }) };
}

function manifestSummary(manifest) {
  if (!manifest) return "<p>No dry-run yet.</p>";
  if (manifest.error) return `<p><strong>Validation failed:</strong> ${escapeHtml(manifest.error.message)}</p>`;
  const totals = manifest.totals ?? {};
  const lines = [`create ${totals.create ?? 0}`, `update ${totals.update ?? 0}`, `unchanged ${totals.unchanged ?? 0}`, `invalid ${totals.invalid ?? 0}`, `duplicate ${totals.duplicate ?? 0}`, `skipped ${totals.skipped ?? 0}`];
  const warnings = (manifest.warnings ?? []).map((w) => `<li>${escapeHtml(w)}</li>`).join("");
  const risky = manifest.risky ?? {};
  const diffs = (manifest.diffSample ?? []).map((d) => `<li>${escapeHtml(d.sheet)} row ${d.row}: ${Object.entries(d.changes).map(([k, v]) => `${escapeHtml(k)} ${escapeHtml(String(v.from))} → ${escapeHtml(String(v.to))}`).join(", ")}</li>`).join("");
  return `<p>${lines.join(" · ")}</p>
${(risky.priceChangesOver50Pct > 0 || risky.archived > 0) ? `<p><strong>Needs your explicit confirmation:</strong> ${risky.priceChangesOver50Pct ?? 0} price changes over 50%, ${risky.archived ?? 0} archived products.</p>` : ""}
${warnings ? `<p>Warnings:</p><ul>${warnings}</ul>` : ""}
${diffs ? `<p>Sample changes:</p><ul>${diffs}</ul>` : ""}
${manifest.applied ? `<p>Applied ${manifest.applied.rows} rows (${manifest.applied.failures} failed).</p>` : ""}
${manifest.rollback ? `<p>Rolled back: ${manifest.rollback.deleted} created rows deleted, ${manifest.rollback.restored} updated rows restored${manifest.rollback.conflicts.length > 0 ? `, ${manifest.rollback.conflicts.length} conflicts (not restored)` : ""}.</p>` : ""}`;
}

async function importDetailPage(client, orgId, jobId, error = null) {
  const orgName = await getOrgName(client, orgId);
  let job;
  try {
    job = await getImportJob(client, orgId, jobId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Import", body: "<p>No such import job.</p>" }) };
  }
  const rows = await getImportJobRows(client, orgId, jobId, { limit: 200 });
  const risky = job.manifest?.risky ?? {};
  const needsConfirm = (risky.priceChangesOver50Pct > 0 || risky.archived > 0);
  const actions = [];
  if (job.status === "uploaded" || job.status === "failed" || job.status === "done") {
    actions.push(`<form method="post" action="/admin/imports/${job.id}/validate"><button type="submit">Validate (dry-run)</button></form>`);
  }
  if (job.status === "awaiting_approval") {
    actions.push(`<form method="post" action="/admin/imports/${job.id}/commit">${needsConfirm ? `<label><input type="checkbox" name="confirm_risky" value="on" required> I reviewed the ${risky.priceChangesOver50Pct ?? 0} price changes over 50% and ${risky.archived ?? 0} archived products</label><br>` : ""}<button type="submit">Commit</button></form>`);
  }
  if (job.status === "done") {
    actions.push(`<form method="post" action="/admin/imports/${job.id}/rollback"><button type="submit">Roll back this import</button></form>`);
    actions.push(`<form method="post" action="/admin/imports/${job.id}/retry"><button type="submit">Retry failed rows</button></form>`);
    actions.push(`<a href="/admin/imports/${job.id}/errors.xlsx">Download failed rows (.xlsx)</a>`);
  }
  const body = `${error ? `<p><strong>${escapeHtml(error)}</strong></p>` : ""}
<p><a href="/admin/imports">← Imports</a></p>
<p>File <strong>${escapeHtml(job.filename)}</strong> · kind ${escapeHtml(job.kind)} · status <strong>${escapeHtml(job.status)}</strong> · schema ${escapeHtml(job.schema_version)} · sha256 ${escapeHtml(job.file_sha256.slice(0, 16))}…</p>
${manifestSummary(job.manifest)}
${actions.join(" ")}
${table(["Sheet", "Row", "Action", "Status", "Error"], rows.map((r) => [
  escapeHtml(r.sheet), String(r.row_number), escapeHtml(r.action ?? ""), escapeHtml(r.status),
  escapeHtml(Array.isArray(r.error) ? r.error.map((e) => e.message).join(" | ") : ""),
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Import ${job.id.slice(0, 8)}`, body }) };
}

async function importUploadRoute(client, orgId, { upload, memberId, traceId }) {
  if (!upload?.file?.bytes?.length) return importUploadPage(client, orgId, "Choose a file to upload.");
  try {
    const storeId = upload.fields.store_id;
    const kind = upload.fields.kind || "upsert";
    const mapping = {};
    if (upload.fields.csv_sheet) mapping.csvSheet = upload.fields.csv_sheet;
    const settings = { blankMeansClear: upload.fields.blank_means_clear === "on" };
    const job = await createImportJob(client, orgId, {
      storeId, kind,
      filename: upload.file.filename || "upload.xlsx",
      contentType: upload.file.contentType,
      fileBytes: upload.file.bytes,
      mapping, settings,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "import_job", entityId: job.id, action: "import_uploaded", details: { filename: job.filename, kind }, traceId });
    return { status: 303, redirect: `/admin/imports/${job.id}` };
  } catch (err) {
    return importUploadPage(client, orgId, err.message);
  }
}

async function importValidateRoute(client, orgId, jobId, { memberId, traceId }) {
  try {
    const { job } = await validateImportJob(client, orgId, jobId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "import_job", entityId: job.id, action: "import_validated", details: { status: job.status }, traceId });
    return { status: 303, redirect: `/admin/imports/${job.id}` };
  } catch (err) {
    return importDetailPage(client, orgId, jobId, err.message);
  }
}

async function importCommitRoute(client, orgId, jobId, { form, memberId, traceId }) {
  try {
    const { job } = await commitImportJob(client, orgId, jobId, { confirmedRisky: form?.get?.("confirm_risky") === "on" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "import_job", entityId: job.id, action: "import_committed", details: { applied: job.manifest?.applied ?? null }, traceId });
    return { status: 303, redirect: `/admin/imports/${job.id}` };
  } catch (err) {
    return importDetailPage(client, orgId, jobId, err.message);
  }
}

async function importRollbackRoute(client, orgId, jobId, { memberId, traceId }) {
  try {
    const { job } = await rollbackImportJob(client, orgId, jobId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "import_job", entityId: job.id, action: "import_rolled_back", details: { rollback: job.manifest?.rollback ?? null }, traceId });
    return { status: 303, redirect: `/admin/imports/${job.id}` };
  } catch (err) {
    return importDetailPage(client, orgId, jobId, err.message);
  }
}

async function importRetryRoute(client, orgId, jobId, { memberId, traceId }) {
  try {
    const { job } = await retryFailedRows(client, orgId, jobId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "import_job", entityId: job.id, action: "import_retried", details: { applied: job.manifest?.applied ?? null }, traceId });
    return { status: 303, redirect: `/admin/imports/${job.id}` };
  } catch (err) {
    return importDetailPage(client, orgId, jobId, err.message);
  }
}

async function importTemplateRoute(url) {
  const format = url.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const template = catalogTemplate({ format });
  return { status: 200, bytes: template.bytes, contentType: template.contentType, filename: template.filename };
}

async function catalogExportRoute(client, orgId, url) {
  const format = url.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const storeId = url.searchParams.get("store") || null;
  const exported = await exportCatalog(client, orgId, { storeId, format });
  return { status: 200, bytes: exported.bytes, contentType: exported.contentType, filename: exported.filename };
}

async function importErrorsRoute(client, orgId, jobId) {
  try {
    const failed = await exportFailedRows(client, orgId, jobId);
    return { status: 200, bytes: failed.bytes, contentType: failed.contentType, filename: failed.filename };
  } catch (err) {
    return importDetailPage(client, orgId, jobId, err.message);
  }
}


// --- Multi-Store Engine routes ---
// Going live and archiving are the owner's explicit yes: these
// POSTs run under the owner's session, and every transition is
// audited with the owner's member id.

async function proposeNicheRoute(client, orgId, { form, memberId, traceId }) {
  try {
    const evidence = {
      competitorCount: Number(form.get("competitors") ?? 0),
      demandIndex: Number(form.get("demand") ?? 0),
      avgMarginBps: Number(form.get("margin_bps") ?? 0),
      saturationIndex: Number(form.get("saturation") ?? 0),
    };
    const niche = await proposeNiche(client, orgId, { name: form.get("name") ?? "", category: form.get("category") ?? "", evidence });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_niche", entityId: niche.id, action: "niche_proposed", details: { name: niche.name, score: niche.score }, traceId });
    return { status: 303, redirect: "/admin/stores" };
  } catch (err) {
    return storesPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function acceptNicheRoute(client, orgId, { nicheId, form, memberId, traceId }) {
  try {
    const { niche, store } = await acceptNiche(client, orgId, nicheId, { storeSlug: form.get("store_slug") ?? "", storeName: form.get("store_name") ?? "", currency: (form.get("currency") ?? "USD").trim().toUpperCase(), country: (form.get("country") ?? "US").trim().toUpperCase() });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_niche", entityId: niche.id, action: "niche_accepted", details: { storeId: store.id }, traceId });
    return { status: 303, redirect: `/admin/stores/${store.id}` };
  } catch (err) {
    return storesPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function rejectNicheRoute(client, orgId, { nicheId, memberId, traceId }) {
  try {
    const niche = await rejectNiche(client, orgId, nicheId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_niche", entityId: niche.id, action: "niche_rejected", details: {}, traceId });
    return { status: 303, redirect: "/admin/stores" };
  } catch (err) {
    return storesPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function transitionStoreRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    const to = (form.get("to") ?? "").trim();
    await transitionStore(client, orgId, storeId, to);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_transition", details: { to }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function createBrandKitRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    const names = (form.get("names") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
    const kit = await createBrandKit(client, orgId, storeId, {
      names,
      story: form.get("story") ?? "",
      palette: { colors: { primary: (form.get("primary") ?? "#111827").trim(), accent: (form.get("accent") ?? "#2563eb").trim() } },
      voice: form.get("voice") ?? "",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_brand_kit", entityId: kit.id, action: "brand_kit_created", details: { storeId }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function brandKitActionRoute(client, orgId, { storeId, kitId, action, memberId, traceId }) {
  try {
    const kit = action === "approve" ? await approveBrandKit(client, orgId, kitId) : await applyBrandKit(client, orgId, kitId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_brand_kit", entityId: kit.id, action: `brand_kit_${action === "approve" ? "approved" : "applied"}`, details: { storeId }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function createStorePageRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    let sections;
    try {
      sections = JSON.parse(form.get("sections") ?? "[]");
    } catch {
      throw Object.assign(new Error("sections must be valid JSON"), { code: "invalid_sections" });
    }
    const page = await createStorePage(client, orgId, storeId, { slug: (form.get("slug") ?? "").trim(), title: form.get("title") ?? "", sections });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_page", entityId: page.id, action: "store_page_created", details: { storeId, slug: page.slug }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function storePageActionRoute(client, orgId, { storeId, pageId, action, memberId, traceId }) {
  try {
    const page = action === "publish" ? await publishStorePage(client, orgId, pageId) : await unpublishStorePage(client, orgId, pageId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_page", entityId: page.id, action: `store_page_${action === "publish" ? "published" : "unpublished"}`, details: { storeId }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function stageStoreRoute(client, orgId, { storeId, memberId, traceId }) {
  try {
    const { store, revision } = await stageStore(client, orgId, storeId, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_staged", details: { revisionNumber: revision.revision_number }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function publishStoreRoute(client, orgId, { storeId, memberId, traceId }) {
  try {
    const { store, revision } = await publishStore(client, orgId, storeId, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_published", details: { revisionNumber: revision.revision_number, status: store.status }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function rollbackStoreRoute(client, orgId, { storeId, memberId, traceId }) {
  try {
    const { revision, rolledBackFrom, rolledBackTo } = await rollbackStore(client, orgId, storeId, { memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_rolled_back", details: { from: rolledBackFrom, to: rolledBackTo, revisionNumber: revision.revision_number }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function verifyDomainRoute(client, orgId, { storeId, domainId, form, memberId, traceId }) {
  try {
    const row = await verifyStoreDomain(client, orgId, storeId, domainId, { probeUrl: (form.get("probe_url") ?? "").trim() });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_domain_status", entityId: row.id, action: "domain_verified", details: { storeId, mappingVerified: row.mapping_verified, certStatus: row.cert_status }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function configurePspRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    const config = await configureStorePsp(client, orgId, storeId, {
      provider: (form.get("provider") ?? "test").trim(),
      mode: (form.get("mode") ?? "test").trim(),
      vaultRef: (form.get("vault_ref") ?? "").trim(),
      approved: form.get("confirm_live") === "yes",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_psp_config", entityId: config.id, action: "psp_configured", details: { storeId, provider: config.provider, mode: config.mode }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function pspActionRoute(client, orgId, { storeId, configId, action, memberId, traceId }) {
  try {
    const config = action === "activate" ? await activateStorePsp(client, orgId, configId) : await disableStorePsp(client, orgId, configId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_psp_config", entityId: config.id, action: `psp_${action === "activate" ? "activated" : "disabled"}`, details: { storeId }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function generatePolicyRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    const facts = {
      contactEmail: (form.get("contact_email") ?? "").trim(),
      returnsWindowDays: form.get("returns_window_days") === "" ? undefined : Number(form.get("returns_window_days")),
      shippingCountries: (form.get("shipping_countries") ?? "").split(",").map((c) => c.trim()).filter(Boolean),
    };
    const policy = await generateStorePolicy(client, orgId, storeId, (form.get("kind") ?? "terms").trim(), facts);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_policy", entityId: policy.id, action: "store_policy_generated", details: { storeId, kind: policy.kind, missingFacts: policy.facts?.missing ?? [] }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function policyActionRoute(client, orgId, { storeId, policyId, action, memberId, traceId }) {
  try {
    const policy = action === "approve" ? await approveStorePolicy(client, orgId, policyId)
      : action === "publish" ? await publishStorePolicy(client, orgId, policyId)
      : await unpublishStorePolicy(client, orgId, policyId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store_policy", entityId: policy.id, action: `store_policy_${action === "approve" ? "approved" : action === "publish" ? "published" : "unpublished"}`, details: { storeId, kind: policy.kind }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function runSeoRoute(client, orgId, { storeId, memberId, traceId }) {
  try {
    const results = await runSeoChecklist(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "seo_checklist_run", details: { results: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])) }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function runQaRoute(client, orgId, { storeId, memberId, traceId }) {
  try {
    const { pass, checks } = await runStoreQa(client, orgId, storeId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_qa_run", details: { pass, failed: checks.filter((c) => !c.pass).map((c) => c.check) }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function createBudgetRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    const budget = await createStoreBudget(client, orgId, storeId, { channel: form.get("channel") ?? "ads", capMinor: Number(form.get("cap_minor")), period: form.get("period") ?? "monthly" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_budget_created", details: { budgetId: budget.id, channel: budget.channel, capMinor: budget.cap_minor, period: budget.period }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function budgetActionRoute(client, orgId, { storeId, budgetId, action, memberId, traceId }) {
  try {
    const budget = action === "activate" ? await activateStoreBudget(client, orgId, budgetId) : await pauseStoreBudget(client, orgId, budgetId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: `store_budget_${action}d`, details: { budgetId: budget.id, channel: budget.channel, period: budget.period, status: budget.status }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function runIsolationRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    const probe = await verifyCustomerIsolation(client, orgId, storeId, form.get("other_store_id") ?? "");
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "store_isolation_probed", details: { probeId: probe.id, otherStoreId: probe.other_store_id, result: probe.result }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

async function saveLibraryThemeRoute(client, orgId, { form, memberId, traceId, storeId }) {
  try {
    const theme = await saveLibraryTheme(client, orgId, {
      name: form.get("name") ?? "",
      tokens: { colors: { primary: (form.get("primary") ?? "#111827").trim(), accent: (form.get("accent") ?? "#2563eb").trim() } },
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "library_theme", entityId: theme.id, action: "library_theme_saved", details: { name: theme.name }, traceId });
    return { status: 303, redirect: storeId ? `/admin/stores/${storeId}` : "/admin/stores" };
  } catch (err) {
    return storeId ? storeDetail(client, orgId, storeId, err.message) : storesPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

async function applyThemeRoute(client, orgId, { storeId, form, memberId, traceId }) {
  try {
    let overrides = {};
    const raw = (form.get("overrides") ?? "").trim();
    if (raw) overrides = JSON.parse(raw);
    await applyThemeToStore(client, orgId, storeId, form.get("library_theme_id") ?? "", overrides);
    await writeAdminAudit(client, { orgId, memberId, entityType: "store", entityId: storeId, action: "theme_applied", details: { libraryThemeId: form.get("library_theme_id") ?? "" }, traceId });
    return { status: 303, redirect: `/admin/stores/${storeId}` };
  } catch (err) {
    return storeDetail(client, orgId, storeId, err.message);
  }
}

// --- Scheduler + Notifications + Roles (Wave 0060) ---

/** GET /admin/scheduler — jobs, run-now buttons, enable toggles, recent runs. */
async function schedulerPage(client, orgId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const jobs = await listSchedulerJobs(client, orgId);
  const runs = await listSchedulerRuns(client, orgId, { limit: 20 });
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>There is no in-repo scheduler: these jobs run only when triggered here or by the <code>scripts/run-scheduler.mjs</code> CLI. External scheduling (Cloud Scheduler / cron) is a later ops step.</p>
<h3>Jobs</h3>
${table(["Job", "Enabled", "Last run", ""], jobs.map((j) => [
  escapeHtml(j.job),
  j.enabled ? "yes" : "no",
  j.last_run_at ? escapeHtml(new Date(j.last_run_at).toLocaleString()) : "never",
  `<form method="post" action="/admin/scheduler/run" style="display:inline"><input type="hidden" name="job" value="${escapeHtml(j.job)}"><button type="submit">Run now</button></form> <form method="post" action="/admin/scheduler/jobs" style="display:inline"><input type="hidden" name="job" value="${escapeHtml(j.job)}"><input type="hidden" name="enabled" value="${j.enabled ? "false" : "true"}"><button type="submit">${j.enabled ? "Disable" : "Enable"}</button></form>`,
]))}
<p><form method="post" action="/admin/scheduler/run"><button type="submit">Run all enabled jobs</button></form></p>
<h3>Recent runs</h3>
${table(["Job", "Status", "Started", "Finished", "Outcome"], runs.map((r) => [
  escapeHtml(r.job),
  escapeHtml(r.status),
  escapeHtml(new Date(r.started_at).toLocaleString()),
  r.finished_at ? escapeHtml(new Date(r.finished_at).toLocaleString()) : "—",
  escapeHtml(JSON.stringify(r.outcome ?? {})),
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Scheduler", body }) };
}

/** GET /admin/notifications — the outbox plus the email provider status. */
async function notificationsPage(client, orgId, url, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeParam = url.searchParams.get("store") || "";
  const statusParam = url.searchParams.get("status") || "";
  const storeIdFilter = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(storeParam) ? storeParam : null;
  const statusFilter = ["queued", "sent", "failed"].includes(statusParam) ? statusParam : null;
  const rows = await listNotifications(client, orgId, { storeId: storeIdFilter, status: statusFilter });
  const emailStatus = await getNotificationProviderStatus(client, orgId, { channel: "email" });
  const providerLine = emailStatus.status === "connected"
    ? `Email provider: <strong>connected</strong> (${escapeHtml(emailStatus.provider)}, since ${escapeHtml(new Date(emailStatus.connected_at).toLocaleString())})`
    : "Email provider: <strong>not connected</strong> — email notifications stay queued until a vault:// credential is connected below. The test provider records messages as sent and never actually sends.";
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>${providerLine}</p>
<form method="post" action="/admin/notifications/providers"><label>Channel <select name="channel"><option value="email">email</option><option value="sms">sms</option><option value="whatsapp">whatsapp</option></select></label> <label>Provider <select name="provider"><option value="email">email</option><option value="test">test</option></select></label> <label>Credential ref <input name="auth_ref" value="vault://notifications/email" size="28"></label> <button type="submit">Connect provider</button></form>
<p>Credential refs must be <code>vault://…</code> — a plaintext credential is refused and never stored.</p>
${storeFilter(stores, storeParam)}
${table(["Template", "Channel", "Provider", "Recipient", "Status", "Queued"], rows.map((r) => [
  escapeHtml(r.template),
  escapeHtml(r.channel),
  escapeHtml(r.provider),
  escapeHtml(r.recipient),
  escapeHtml(r.status),
  escapeHtml(new Date(r.created_at).toLocaleString()),
]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Notifications", body }) };
}

/** GET /admin/roles — roles, their permissions, and member assignments. */
async function rolesPage(client, orgId, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const roles = await listRoles(client, orgId);
  const { rows: perms } = await client.query(
    `SELECT rp.role_id, rp.permission FROM role_permissions rp
     JOIN owner_roles r ON r.id = rp.role_id WHERE r.org_id = $1 ORDER BY rp.permission`,
    [orgId],
  );
  const { rows: assignments } = await client.query(
    `SELECT ra.role_id, ra.member_id, m.role AS member_role, m.user_id
     FROM role_assignments ra
     JOIN owner_roles r ON r.id = ra.role_id
     JOIN organization_members m ON m.id = ra.member_id
     WHERE r.org_id = $1 ORDER BY m.role, m.user_id`,
    [orgId],
  );
  const { rows: members } = await client.query(
    "SELECT id, user_id, role FROM organization_members WHERE org_id = $1 ORDER BY role, user_id",
    [orgId],
  );
  const permsByRole = new Map();
  for (const p of perms) {
    if (!permsByRole.has(p.role_id)) permsByRole.set(p.role_id, []);
    permsByRole.get(p.role_id).push(p.permission);
  }
  const assignmentsByRole = new Map();
  for (const a of assignments) {
    if (!assignmentsByRole.has(a.role_id)) assignmentsByRole.set(a.role_id, []);
    assignmentsByRole.get(a.role_id).push(a);
  }
  const roleSections = roles.map((role) => {
    const granted = permsByRole.get(role.id) ?? [];
    const assigned = assignmentsByRole.get(role.id) ?? [];
    const ungranted = RBAC_PERMISSIONS.filter((p) => !granted.includes(p));
    return `<h3>${escapeHtml(role.name)}</h3>
<p>${escapeHtml(role.description ?? "")}</p>
<p>Permissions: ${granted.length ? granted.map((p) => `${escapeHtml(p)} <form method="post" action="/admin/roles/${role.id}/permissions/${escapeHtml(p)}/revoke" style="display:inline"><button type="submit">Revoke</button></form>`).join(" · ") : "none"}</p>
${ungranted.length ? `<form method="post" action="/admin/roles/${role.id}/permissions"><label>Grant <select name="permission">${ungranted.map((p) => `<option value="${p}">${p}</option>`).join("")}</select></label> <button type="submit">Grant</button></form>` : "<p>All permissions granted.</p>"}
<p>Assigned to: ${assigned.length ? assigned.map((a) => `${escapeHtml(a.user_id.slice(0, 8))} (${escapeHtml(a.member_role)}) <form method="post" action="/admin/roles/${role.id}/unassign/${a.member_id}" style="display:inline"><button type="submit">Unassign</button></form>`).join(" · ") : "nobody"}</p>
${members.length ? `<form method="post" action="/admin/roles/${role.id}/assign"><label>Assign <select name="member_id">${members.map((m) => `<option value="${m.id}">${escapeHtml(m.user_id.slice(0, 8))} (${escapeHtml(m.role)})</option>`).join("")}</select></label> <button type="submit">Assign role</button></form>` : "<p>No members yet.</p>"}`;
  }).join("");
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>Roles are managed by owners only (<code>roles.manage</code>). Owners always have every permission; other members have only what an assigned role grants. There is no staff signup in this wave.</p>
<form method="post" action="/admin/roles"><label>Name <input name="name" size="24" required></label> <label>Description <input name="description" size="40"></label> <button type="submit">Create role</button></form>
${roles.length === 0 ? "<p>No roles yet.</p>" : roleSections}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Roles", body }) };
}

/** POST /admin/scheduler/run — run one job, or all enabled jobs. RBAC: scheduler.run. */
async function schedulerRunRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "scheduler.run");
  if (denied) return denied;
  const job = form.get("job") || null;
  try {
    const provider = createTestProvider({ webhookSecret: process.env.PSP_TEST_WEBHOOK_SECRET ?? "d2c-admin-secret" });
    const results = await runScheduler(client, orgId, { job: job || null, provider });
    const list = Array.isArray(results) ? results : [results];
    for (const r of list) {
      await writeAdminAudit(client, { orgId, memberId, entityType: "scheduler_run", entityId: r.runId, action: "scheduler_run", details: { job: r.job, status: r.status }, traceId });
    }
    const failed = list.filter((r) => r.status === "failed");
    if (failed.length > 0) {
      return schedulerPage(client, orgId, `Some jobs failed: ${failed.map((r) => `${r.job} (${r.outcome?.error ?? "error"})`).join(", ")}`);
    }
    return schedulerPage(client, orgId, null, `Ran ${list.map((r) => `${r.job}: ${r.status}`).join(", ")}.`);
  } catch (err) {
    return schedulerPage(client, orgId, err.message);
  }
}

/** GET /admin/ai-brain — Wave 0069: Self-hosted LLM Brain.
 * Provider status (enabled, models per tier), recent llm_calls
 * (latest 20, no prompt text — the table stores only the prompt
 * SHA-256), recent brain_cycles (latest 10, outcome counts), and
 * the fallback rate measured over the listed calls ("no calls yet"
 * when there are zero calls, never an invented 0%).
 * The engine stores no probe history, so a last-probe result is
 * shown only when a probe was just run (the `probe` render arg);
 * otherwise the page says "not probed yet". */
async function aiBrainPage(client, orgId, { error = null, note = null, probe = null } = {}) {
  const orgName = await getOrgName(client, orgId);
  const stored = await listLlmProviders(client, orgId);
  const byProvider = new Map(stored.map((p) => [p.provider, p]));
  const { rows: calls } = await client.query(
    `SELECT id, task, tier, model, prompt_sha256, tokens, latency_ms, llm_used,
       fallback_reason, created_at
     FROM llm_calls WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20`,
    [orgId],
  );
  const { rows: cycles } = await client.query(
    `SELECT id, status, started_at, finished_at, outcome
     FROM brain_cycles WHERE org_id = $1 ORDER BY created_at DESC LIMIT 10`,
    [orgId],
  );
  const fallbackCount = calls.filter((c) => c.llm_used === false).length;
  const fallbackLine = calls.length === 0
    ? "Fallback rate: no calls yet."
    : `Fallback rate: ${Math.round((fallbackCount / calls.length) * 100)}% of the ${calls.length} most recent call${calls.length === 1 ? "" : "s"} fell back (llm_used false), measured over the calls listed below.`;
  const probeLine = probe
    ? `Last probe: <strong>${probe.reachable ? "reachable" : "not reachable"}</strong> (status ${escapeHtml(String(probe.status))}${probe.latencyMs != null ? `, ${escapeHtml(String(probe.latencyMs))} ms` : ""}${probe.probed ? `, via ${escapeHtml(probe.probed)}` : ""}) — ${escapeHtml(probe.detail ?? "")}`
    : "Last probe: not probed yet — use Probe below. Probing sends no prompt.";
  const providerSections = LLM_PROVIDERS.map((name) => {
    const row = byProvider.get(name);
    return `<h3>${escapeHtml(name)}${row?.enabled ? "" : " (disabled)"}</h3>
<p>Models — draft: ${escapeHtml(row?.modelDraft ?? "sarvam-30b")} · suggest: ${escapeHtml(row?.modelSuggest ?? "sarvam-30b")} · summarize: ${escapeHtml(row?.modelSummarize ?? "sarvam-30b")}${row?.baseUrlRef ? ` · ref: ${escapeHtml(row.baseUrlRef)}` : " · no base URL ref configured"}</p>
<form method="post" action="/admin/ai-brain/providers"><input type="hidden" name="provider" value="${escapeHtml(name)}"><label>Base URL ref <input name="base_url_ref" value="${escapeHtml(row?.baseUrlRef ?? "")}" size="28" placeholder="env:LLM_BASE_URL"></label> <label>Draft model <input name="model_draft" value="${escapeHtml(row?.modelDraft ?? "")}" size="16"></label> <label>Suggest model <input name="model_suggest" value="${escapeHtml(row?.modelSuggest ?? "")}" size="16"></label> <label>Summarize model <input name="model_summarize" value="${escapeHtml(row?.modelSummarize ?? "")}" size="16"></label> <label>Enabled <select name="enabled"><option value="true"${row?.enabled !== false ? " selected" : ""}>yes</option><option value="false"${row?.enabled === false ? " selected" : ""}>no</option></select></label> <button type="submit">Save provider</button></form>
<p>Base URL ref must look like <code>env:NAME</code> or <code>vault://…</code> — a raw URL or credential is refused and never stored. The actual URL is never shown here.</p>`;
  }).join("");
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>The brain drafts suggestions only — it never changes prices, inventory, orders, ads, or payouts, and never executes a plan. Suggestions need an owner decision. The <code>test</code> provider returns labelled test text with no live model; the <code>self-hosted</code> provider is unreachable until provisioned.</p>
<p>${probeLine}</p>
<p><form method="post" action="/admin/ai-brain/probe"><button type="submit">Probe endpoint</button></form></p>
<p><form method="post" action="/admin/ai-brain/run"><button type="submit">Run brain cycle now</button></form></p>
${providerSections}
<h3>Fallback rate</h3>
<p>${fallbackLine}</p>
<h3>Recent LLM calls (latest 20)</h3>
${table(["Task", "Tier", "Model", "Tokens", "Latency (ms)", "LLM used", "Fallback reason", "Prompt SHA-256", "When"], calls.map((c) => [
  escapeHtml(c.task),
  escapeHtml(c.tier),
  escapeHtml(c.model ?? "—"),
  c.tokens == null ? "—" : escapeHtml(String(c.tokens)),
  c.latency_ms == null ? "—" : escapeHtml(String(c.latency_ms)),
  c.llm_used ? "yes" : "no",
  escapeHtml(c.fallback_reason ?? "—"),
  escapeHtml((c.prompt_sha256 ?? "").slice(0, 12)),
  escapeHtml(new Date(c.created_at).toLocaleString()),
]))}
<h3>Recent brain cycles (latest 10)</h3>
${table(["Status", "Started", "Finished", "Reviewed", "Drafted", "LLM used", "Fallbacks", "Alerts open", "Approvals pending"], cycles.map((c) => {
  const o = c.outcome ?? {};
  return [
    escapeHtml(c.status),
    escapeHtml(new Date(c.started_at).toLocaleString()),
    c.finished_at ? escapeHtml(new Date(c.finished_at).toLocaleString()) : "—",
    o.opportunitiesReviewed ?? "—",
    o.suggestionsDrafted ?? "—",
    o.llmUsed == null ? "—" : (o.llmUsed ? "yes" : "no"),
    o.fallbackCount ?? "—",
    o.alertsOpen ?? "—",
    o.approvalsPending ?? "—",
  ];
}))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "AI Brain", body }) };
}

/** POST /admin/ai-brain/providers — save one provider config. RBAC: ai.brain.manage. */
async function aiBrainSaveProviderRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ai.brain.manage");
  if (denied) return denied;
  try {
    const provider = (form.get("provider") ?? "").trim();
    const baseUrlRef = (form.get("base_url_ref") ?? "").trim() || null;
    const modelDraft = (form.get("model_draft") ?? "").trim() || null;
    const modelSuggest = (form.get("model_suggest") ?? "").trim() || null;
    const modelSummarize = (form.get("model_summarize") ?? "").trim() || null;
    const enabled = form.get("enabled") !== "false";
    const row = await setLlmProvider(client, orgId, { provider, baseUrlRef, modelDraft, modelSuggest, modelSummarize, enabled });
    await writeAdminAudit(client, { orgId, memberId, entityType: "llm_provider", entityId: row.id, action: "llm_provider_saved", details: { provider }, traceId });
    return aiBrainPage(client, orgId, { note: `Provider ${provider} saved.` });
  } catch (err) {
    return aiBrainPage(client, orgId, { error: err.message });
  }
}

/** POST /admin/ai-brain/probe — probe the configured endpoint (no prompt sent). RBAC: ai.brain.manage. */
async function aiBrainProbeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ai.brain.manage");
  if (denied) return denied;
  try {
    const probe = await probeLlmEndpoint(client, orgId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "llm_provider", entityId: null, action: "llm_endpoint_probed", details: { reachable: probe.reachable, status: String(probe.status) }, traceId });
    return aiBrainPage(client, orgId, { probe, note: probe.reachable ? "Endpoint reachable." : "Endpoint not reachable — see the probe result." });
  } catch (err) {
    return aiBrainPage(client, orgId, { error: err.message });
  }
}

/** POST /admin/ai-brain/run — run one brain cycle now. RBAC: ai.brain.manage. */
async function aiBrainRunRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "ai.brain.manage");
  if (denied) return denied;
  try {
    const result = await runScheduler(client, orgId, { job: "brain_cycle" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "scheduler_run", entityId: result.runId, action: "scheduler_run", details: { job: result.job, status: result.status }, traceId });
    if (result.status === "failed") {
      return aiBrainPage(client, orgId, { error: `Brain cycle failed: ${result.outcome?.error ?? "error"}` });
    }
    const outcome = result.outcome?.outcome ?? {};
    return aiBrainPage(client, orgId, { note: `Brain cycle ${result.status}: ${outcome.opportunitiesReviewed ?? 0} reviewed, ${outcome.suggestionsDrafted ?? 0} drafted, ${outcome.fallbackCount ?? 0} fallbacks.` });
  } catch (err) {
    return aiBrainPage(client, orgId, { error: err.message });
  }
}

/** POST /admin/scheduler/jobs — enable or disable one job. RBAC: scheduler.run. */
async function schedulerJobToggleRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "scheduler.run");
  if (denied) return denied;
  try {
    const job = form.get("job") ?? "";
    const enabled = form.get("enabled") === "true";
    const row = await setSchedulerJobEnabled(client, orgId, job, enabled);
    await writeAdminAudit(client, { orgId, memberId, entityType: "scheduler_job", entityId: row.id, action: enabled ? "scheduler_job_enabled" : "scheduler_job_disabled", details: { enabled }, traceId });
    return { status: 303, redirect: "/admin/scheduler" };
  } catch (err) {
    return schedulerPage(client, orgId, err.message);
  }
}

/** POST /admin/notifications/providers — connect a provider (vault:// refs only). RBAC: notifications.manage. */
async function notificationProviderConnectRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "notifications.manage");
  if (denied) return denied;
  try {
    const channel = form.get("channel") ?? "email";
    const provider = form.get("provider") ?? "email";
    const authRef = (form.get("auth_ref") ?? "").trim() || null;
    const connected = await connectNotificationProvider(client, orgId, { channel, provider, authRef });
    await writeAdminAudit(client, { orgId, memberId, entityType: "notification_provider", entityId: connected.id, action: "notification_provider_connected", details: { channel, provider }, traceId });
    return { status: 303, redirect: "/admin/notifications" };
  } catch (err) {
    return notificationsPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

// --- Wave 0072 (Builder C): WhatsApp admin page + RBAC ---
//
// Sections: provider status (honest — test records only, 'whatsapp'
// provider rows stay queued until a transport lands), template
// registry, message queue, opt-in list, funnel rules + recent funnel
// events, festival campaigns. All data comes from real rows only.
// Price-drop alerts are NOT in the registry (NOT BUILT: no price
// history exists and wishlist rows are not attributable to a phone).
//
// Builder A's engine (packages/commerce-core/src/whatsapp.mjs) and
// migration 0072 landed while this page was being built: the write
// routes below call the engine's exact functions (recordOptIn,
// recordOptOut, createFunnel, setFunnelActive,
// createFestivalCampaign, runFestivalCampaign, sendWhatsApp) via a
// dynamic import, so a missing engine still fails closed with
// code whatsapp_engine_unavailable instead of breaking the admin.
// Record-keeping reads on this page are direct SQL against the
// design-note schema, exactly like the roles page's direct
// role_permissions reads.

const WHATSAPP_TEMPLATES = [
  { name: "order_confirm", templateClass: "utility" },
  { name: "shipping_update", templateClass: "utility" },
  { name: "cart_recovery", templateClass: "utility" },
  { name: "festival_reengage", templateClass: "marketing" },
];
const WHATSAPP_UTILITY_TEMPLATES = WHATSAPP_TEMPLATES.filter((t) => t.templateClass === "utility").map((t) => t.name);
const WHATSAPP_TEMPLATE_NAMES = WHATSAPP_TEMPLATES.map((t) => t.name).concat(["funnel_dm"]);

function whatsappError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Same E.164 rule as the engine's WHATSAPP_E164_RE (8-15 digits
// after the leading +; no country-code guessing).
function isE164Phone(phone) {
  return /^\+[1-9][0-9]{7,14}$/.test(phone ?? "");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function whatsappTablesInstalled(client) {
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name IN ('wa_optins', 'wa_messages', 'wa_funnels', 'wa_funnel_events', 'wa_campaigns')`,
  );
  return rows.length === 5;
}

/** Load Builder A's engine if it has landed; fail closed otherwise. */
async function loadWhatsappEngine() {
  try {
    return await import("../../../packages/commerce-core/src/whatsapp.mjs");
  } catch {
    throw whatsappError(
      "whatsapp_engine_unavailable",
      "The WhatsApp send engine is not installed yet (Wave 0072 Builder A has not landed whatsapp.mjs) — nothing was sent.",
    );
  }
}

async function requireWhatsappStore(client, orgId, storeId) {
  if (!UUID_RE.test(storeId ?? "")) throw whatsappError("invalid_store", "a valid store is required");
  const { rows: [store] } = await client.query("SELECT id FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw whatsappError("invalid_store", "no such store in this org");
  return store;
}

/** GET /admin/whatsapp — provider status, templates, queue, opt-ins, funnels, campaigns. */
async function whatsappPage(client, orgId, url, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeParam = url.searchParams.get("store") || "";
  const storeIdFilter = UUID_RE.test(storeParam) ? storeParam : null;
  const installed = await whatsappTablesInstalled(client);
  const pendingNotice = installed
    ? ""
    : "<p><strong>WhatsApp data tables are not installed yet</strong> (migration 0072 pending) — the queue, opt-ins, funnels and campaigns below will appear once they land. Provider status and templates are shown now.</p>";
  const waStatus = await getNotificationProviderStatus(client, orgId, { channel: "whatsapp" });
  const providerLine = waStatus.status === "connected" && waStatus.provider === "whatsapp"
    ? `WhatsApp provider: <strong>connected</strong> (vault:// credential ref, since ${escapeHtml(new Date(waStatus.connected_at).toLocaleString())}) — no live sends in this wave: WhatsApp-provider messages stay queued until a transport lands. Live sends also need a WABA account, phone, Cloud API token and Meta template approvals (Harshal-side).`
    : waStatus.status === "connected"
      ? `WhatsApp provider: <strong>connected via the test provider</strong> — the test provider records messages and never actually sends.`
      : "WhatsApp provider: <strong>not connected</strong> — WhatsApp messages stay queued until a vault:// credential is connected below. The test provider records messages as sent and never actually sends.";
  let messages = [];
  let optins = [];
  let funnels = [];
  let funnelEvents = [];
  let campaigns = [];
  if (installed) {
    const msgParams = [orgId];
    let msgWhere = "org_id = $1";
    if (storeIdFilter) { msgParams.push(storeIdFilter); msgWhere += ` AND store_id = $${msgParams.length}`; }
    ({ rows: messages } = await client.query(
      `SELECT template, class, provider, status, reason, cost_minor, created_at FROM wa_messages
       WHERE ${msgWhere} ORDER BY created_at DESC LIMIT 50`, msgParams));
    const optParams = [orgId];
    let optWhere = "org_id = $1";
    if (storeIdFilter) { optParams.push(storeIdFilter); optWhere += ` AND store_id = $${optParams.length}`; }
    ({ rows: optins } = await client.query(
      `SELECT phone, status, customer_id, created_at FROM wa_optins
       WHERE ${optWhere} ORDER BY created_at DESC LIMIT 50`, optParams));
    const funParams = [orgId];
    let funWhere = "org_id = $1";
    if (storeIdFilter) { funParams.push(storeIdFilter); funWhere += ` AND store_id = $${funParams.length}`; }
    ({ rows: funnels } = await client.query(
      `SELECT id, keyword, dm_template, link, active FROM wa_funnels
       WHERE ${funWhere} ORDER BY keyword`, funParams));
    ({ rows: funnelEvents } = await client.query(
      `SELECT comment_ref, matched, dm_status, reason, created_at FROM wa_funnel_events
       WHERE org_id = $1 ORDER BY created_at DESC LIMIT 50`, [orgId]));
    const campParams = [orgId];
    let campWhere = "org_id = $1";
    if (storeIdFilter) { campParams.push(storeIdFilter); campWhere += ` AND store_id = $${campParams.length}`; }
    ({ rows: campaigns } = await client.query(
      `SELECT id, kind, festival_name, template, status, approval_id, created_at FROM wa_campaigns
       WHERE ${campWhere} ORDER BY created_at DESC LIMIT 20`, campParams));
  }
  const storeOptions = stores.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
${pendingNotice}
<h3>Provider status</h3>
<p>${providerLine}</p>
<form method="post" action="/admin/whatsapp/providers"><label>Provider <select name="provider"><option value="whatsapp">whatsapp</option><option value="test">test</option></select></label> <label>Credential ref <input name="auth_ref" value="vault://notifications/whatsapp" size="28"></label> <button type="submit">Connect provider</button></form>
<p>Credential refs must be <code>vault://…</code> — a plaintext credential is refused and never stored. Live Comment-to-DM listening needs an Instagram connection + Meta app webhook (Harshal-side, not built in this wave).</p>
<h3>Templates</h3>
${table(["Template", "Class"], WHATSAPP_TEMPLATES.map((t) => [escapeHtml(t.name), escapeHtml(t.templateClass)]))}
<p>Price-drop alerts are not offered: no price-history table exists and wishlist rows are not attributable to a phone.</p>
${storeFilter(stores, storeParam)}
<h3>Message queue</h3>
${table(["Template", "Class", "Provider", "Status", "Reason", "Cost (minor)"], messages.map((m) => [
  escapeHtml(m.template),
  escapeHtml(m.class),
  escapeHtml(m.provider),
  escapeHtml(m.status),
  escapeHtml(m.reason ?? "—"),
  m.cost_minor === null || m.cost_minor === undefined ? "unknown" : String(m.cost_minor),
]))}
<h3>Opt-ins</h3>
${table(["Phone", "Status", "Customer", "Since"], optins.map((o) => [
  escapeHtml(o.phone),
  escapeHtml(o.status),
  o.customer_id ? escapeHtml(o.customer_id.slice(0, 8)) : "—",
  escapeHtml(new Date(o.created_at).toISOString().slice(0, 10)),
]))}
<form method="post" action="/admin/whatsapp/optins"><label>Phone (E.164) <input name="phone" placeholder="+14155550123" required></label> <label>Store <select name="store_id">${storeOptions}</select></label> <label>Customer ID (optional) <input name="customer_id"></label> <button type="submit">Record opt-in</button></form>
<form method="post" action="/admin/whatsapp/optout"><label>Phone (E.164) <input name="phone" placeholder="+14155550123" required></label> <label>Store <select name="store_id">${storeOptions}</select></label> <button type="submit">Record opt-out</button></form>
<h3>Funnel rules</h3>
${table(["Keyword", "DM template", "Link", "Active", ""], funnels.map((f) => [
  escapeHtml(f.keyword),
  escapeHtml(f.dm_template),
  f.link ? escapeHtml(f.link) : "—",
  f.active ? "yes" : "no",
  `<form method="post" action="/admin/whatsapp/funnels/${f.id}/toggle" style="display:inline"><button type="submit">${f.active ? "Deactivate" : "Activate"}</button></form>`,
]))}
<form method="post" action="/admin/whatsapp/funnels"><label>Keyword <input name="keyword" required></label> <label>DM template <select name="dm_template">${WHATSAPP_TEMPLATE_NAMES.map((t) => `<option value="${t}">${t}</option>`).join("")}</select></label> <label>Link (optional) <input name="link" size="30"></label> <label>Store <select name="store_id">${storeOptions}</select></label> <button type="submit">Create funnel rule</button></form>
<p>Matching is a deterministic whole-word, case-insensitive keyword match. A matched comment records an event; a DM sends only when an opt-in exists for the commenter, otherwise the event stays <code>needs_optin</code>. Live Instagram listening is not connected in this wave — rules and manual test events only.</p>
<h3>Recent funnel events</h3>
${table(["Comment ref", "Matched", "DM status", "Reason"], funnelEvents.map((e) => [
  escapeHtml(e.comment_ref),
  e.matched ? "yes" : "no",
  escapeHtml(e.dm_status),
  escapeHtml(e.reason ?? "—"),
]))}
<h3>Festival campaigns</h3>
${table(["Kind", "Festival", "Template", "Status", "Approval", "Created", ""], campaigns.map((c) => [
  escapeHtml(c.kind),
  escapeHtml(c.festival_name),
  escapeHtml(c.template),
  escapeHtml(c.status),
  c.approval_id ? escapeHtml(c.approval_id.slice(0, 8)) : "—",
  escapeHtml(new Date(c.created_at).toISOString().slice(0, 10)),
  c.status === "approved"
    ? `<form method="post" action="/admin/whatsapp/campaigns/${c.id}/run" style="display:inline"><button type="submit">Run campaign</button></form>`
    : "",
]))}
<form method="post" action="/admin/whatsapp/campaigns"><label>Festival name <input name="festival_name" required></label> <label>Store <select name="store_id">${storeOptions}</select></label> <button type="submit">Create festival campaign (draft)</button></form>
<p>Festival re-engagement goes only to opted-in phones of the store, and only after an approval — a draft campaign cannot run.</p>
<h3>Test send</h3>
<form method="post" action="/admin/whatsapp/test-send"><label>Template <select name="template">${WHATSAPP_UTILITY_TEMPLATES.map((t) => `<option value="${t}">${t}</option>`).join("")}</select></label> <label>Phone (E.164, must be opted in) <input name="phone" placeholder="+14155550123" required></label> <label>Order / cart reference <input name="reference" placeholder="ORD-1 or cart id" required></label> <label>Store <select name="store_id">${storeOptions}</select></label> <button type="submit">Send test message</button></form>
<p>Test sends use utility templates only, to an opted-in phone, via the test provider — never a live send.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "WhatsApp", body }) };
}

/** POST /admin/whatsapp/providers — connect the WhatsApp provider (vault:// refs only). RBAC: whatsapp.manage. */
async function whatsappProviderConnectRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const provider = form.get("provider") ?? "whatsapp";
    const authRef = (form.get("auth_ref") ?? "").trim() || null;
    if (authRef !== null && !authRef.startsWith("vault://")) {
      throw whatsappError(
        "notification_plaintext_credential_refused",
        "auth_ref must be a vault:// ref — a plaintext credential is refused and never stored",
      );
    }
    const connected = await connectNotificationProvider(client, orgId, { channel: "whatsapp", provider, authRef });
    await writeAdminAudit(client, { orgId, memberId, entityType: "notification_provider", entityId: connected.id, action: "whatsapp_provider_connected", details: { channel: "whatsapp", provider }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/optins — record an opt-in (E.164 phone, store, optional customer). RBAC: whatsapp.manage. */
async function whatsappOptInRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const phone = (form.get("phone") ?? "").trim();
    if (!isE164Phone(phone)) throw whatsappError("invalid_phone", "phone must be E.164 (leading +, no country-code guessing) — e.g. +14155550123");
    const storeId = form.get("store_id") ?? "";
    await requireWhatsappStore(client, orgId, storeId);
    const customerIdRaw = (form.get("customer_id") ?? "").trim() || null;
    if (customerIdRaw !== null && !UUID_RE.test(customerIdRaw)) throw whatsappError("invalid_customer", "customer_id must be a UUID when given");
    const engine = await loadWhatsappEngine();
    const row = await engine.recordOptIn(client, orgId, { storeId, phone, customerId: customerIdRaw, source: "admin" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_optin", entityId: row.id, action: "whatsapp_optin_recorded", details: { phone, storeId }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/optout — record an opt-out (E.164 phone, store). RBAC: whatsapp.manage. */
async function whatsappOptOutRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const phone = (form.get("phone") ?? "").trim();
    if (!isE164Phone(phone)) throw whatsappError("invalid_phone", "phone must be E.164 (leading +, no country-code guessing) — e.g. +14155550123");
    const storeId = form.get("store_id") ?? "";
    await requireWhatsappStore(client, orgId, storeId);
    const engine = await loadWhatsappEngine();
    const row = await engine.recordOptOut(client, orgId, { storeId, phone, source: "admin" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_optin", entityId: row.id, action: "whatsapp_optout_recorded", details: { phone, storeId }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/funnels — create a funnel rule (engine lowercases the keyword). RBAC: whatsapp.manage. */
async function whatsappFunnelCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const keyword = (form.get("keyword") ?? "").trim();
    if (!keyword || keyword.length > 100) throw whatsappError("invalid_keyword", "keyword is required (max 100 characters)");
    const dmTemplate = form.get("dm_template") ?? "";
    if (!WHATSAPP_TEMPLATE_NAMES.includes(dmTemplate)) throw whatsappError("invalid_template", "dm_template must be one of the WhatsApp templates");
    const link = (form.get("link") ?? "").trim() || null;
    if (link !== null && !/^https?:\/\//.test(link)) throw whatsappError("invalid_link", "link must start with http:// or https:// when given");
    const storeId = form.get("store_id") ?? "";
    await requireWhatsappStore(client, orgId, storeId);
    const engine = await loadWhatsappEngine();
    const row = await engine.createFunnel(client, orgId, { storeId, keyword, dmTemplate, link });
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_funnel", entityId: row.id, action: "whatsapp_funnel_created", details: { keyword: row.keyword, storeId }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/funnels/:id/toggle — flip a funnel rule's active flag. RBAC: whatsapp.manage. */
async function whatsappFunnelToggleRoute(client, orgId, { funnelId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const { rows: [current] } = await client.query(
      "SELECT active FROM wa_funnels WHERE id = $1 AND org_id = $2",
      [funnelId, orgId],
    );
    if (!current) throw whatsappError("funnel_not_found", "no such funnel rule in this org");
    const engine = await loadWhatsappEngine();
    const row = await engine.setFunnelActive(client, orgId, funnelId, !current.active);
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_funnel", entityId: row.id, action: row.active ? "whatsapp_funnel_activated" : "whatsapp_funnel_deactivated", details: { active: row.active }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/campaigns — create a festival campaign draft. RBAC: whatsapp.manage. */
async function whatsappCampaignCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const storeId = form.get("store_id") ?? "";
    await requireWhatsappStore(client, orgId, storeId);
    const festivalName = (form.get("festival_name") ?? "").trim();
    if (!festivalName || festivalName.length > 200) throw whatsappError("invalid_festival_name", "festival name is required (max 200 characters)");
    const engine = await loadWhatsappEngine();
    const row = await engine.createFestivalCampaign(client, orgId, { storeId, festivalName, template: "festival_reengage", params: {} });
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_campaign", entityId: row.id, action: "whatsapp_campaign_created", details: { kind: "festival_reengage", festivalName, storeId }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/campaigns/:id/run — run an APPROVED festival campaign. RBAC: whatsapp.manage. The engine enforces approved-only. */
async function whatsappCampaignRunRoute(client, orgId, { campaignId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.manage");
  if (denied) return denied;
  try {
    const engine = await loadWhatsappEngine();
    if (typeof engine.runFestivalCampaign !== "function") {
      throw whatsappError("whatsapp_engine_unavailable", "the WhatsApp send engine does not export runFestivalCampaign — nothing was sent");
    }
    await engine.runFestivalCampaign(client, orgId, campaignId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_campaign", entityId: campaignId, action: "whatsapp_campaign_run", details: {}, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/whatsapp/test-send — test send, utility template only, opted-in phone only. RBAC: whatsapp.send. */
async function whatsappTestSendRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "whatsapp.send");
  if (denied) return denied;
  try {
    const template = form.get("template") ?? "";
    if (!WHATSAPP_UTILITY_TEMPLATES.includes(template)) {
      throw whatsappError("marketing_template_not_allowed", "test sends use utility templates only — marketing templates need an approved campaign");
    }
    const phone = (form.get("phone") ?? "").trim();
    if (!isE164Phone(phone)) throw whatsappError("invalid_phone", "phone must be E.164 (leading +, no country-code guessing) — e.g. +14155550123");
    const storeId = form.get("store_id") ?? "";
    await requireWhatsappStore(client, orgId, storeId);
    const reference = (form.get("reference") ?? "").trim();
    if (!reference) throw whatsappError("invalid_reference", "an order / cart reference is required for the test send");
    const params = template === "cart_recovery" ? { cartId: reference } : { orderId: reference };
    const { rows: [optin] } = await client.query(
      "SELECT id FROM wa_optins WHERE org_id = $1 AND store_id = $2 AND phone = $3 AND status = 'opted_in'",
      [orgId, storeId, phone],
    );
    if (!optin) {
      throw whatsappError("whatsapp_optin_missing", "no opted-in WhatsApp record for this phone and store — test sends go only to opted-in phones");
    }
    const engine = await loadWhatsappEngine();
    if (typeof engine.sendWhatsApp !== "function") {
      throw whatsappError("whatsapp_engine_unavailable", "the WhatsApp send engine does not export sendWhatsApp — nothing was sent");
    }
    const message = await engine.sendWhatsApp(client, orgId, { storeId, phone, template, params });
    await writeAdminAudit(client, { orgId, memberId, entityType: "wa_message", entityId: message.id, action: "whatsapp_test_send", details: { template, storeId }, traceId });
    return { status: 303, redirect: "/admin/whatsapp" };
  } catch (err) {
    return whatsappPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

// --- Wave 0074 (Builder B): Shipment tracking + NDR admin pages ---
//
// GET /admin/shipments — every fulfilment with its tracking
// number / carrier / status, filterable by status + carrier, each
// with its real tracking-event timeline and an NDR notice when an
// open case exists. POST /admin/shipments/:id/tracking records a
// tracking number (engine: recordTrackingId — queues the
// tracking_id_shared message, never claims delivery);
// POST /admin/shipments/:id/events records one manual event
// (engine: recordTrackingEvent, source 'manual').
// GET /admin/shipments/ndr — the open NDR queue with per-case
// actions: contact the customer (engine: contactNdrCustomer —
// at most max_attempts contacts, then the case stays open for
// the owner) and resolve with an explicit action (engine:
// resolveNdrCase — the state machine decides what is legal:
// rescheduled / address_corrected / refused need the case to be
// customer_contacted first, rma needs refused).
// All data comes from real rows only; nothing is invented. Reads
// are direct SQL against the migration-0074 tables (the Wave
// 0072 WhatsApp precedent); writes go through the engines.
// Writes are RBAC-guarded (shipments.track.manage /
// shipments.ndr.manage) and audited. The engines load lazily
// (dynamic import), exactly like the WhatsApp page: a missing
// engine fails closed with code shipments_engine_unavailable
// instead of breaking the admin.

function shipmentsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Load Builder A's engines if they have landed; fail closed otherwise. */
async function loadShipmentsEngine() {
  try {
    return await import("../../../packages/commerce-core/src/shipments.mjs");
  } catch {
    throw shipmentsError(
      "shipments_engine_unavailable",
      "The shipment tracking engine is not installed yet (Wave 0074 Builder A has not landed shipments.mjs) — nothing was recorded.",
    );
  }
}

async function loadNdrEngine() {
  try {
    return await import("../../../packages/commerce-core/src/ndr.mjs");
  } catch {
    throw shipmentsError(
      "shipments_engine_unavailable",
      "The NDR engine is not installed yet (Wave 0074 Builder A has not landed ndr.mjs) — nothing was recorded.",
    );
  }
}

async function shipmentsTablesInstalled(client) {
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name IN ('tracking_events', 'shipment_carriers', 'shipment_ndr_cases', 'ndr_attempts', 'ndr_reasons')`,
  );
  return rows.length === 5;
}

/** GET-page gate: owners pass via has_permission; a null memberId (direct callers) skips the gate, like gateW64View. */
async function gateShipmentsView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

/** GET /admin/shipments — fulfilments with timelines + open NDR notices. */
async function shipmentsPage(client, orgId, url, { memberId = null } = {}, error = null, note = null) {
  const denied = await gateShipmentsView(client, orgId, memberId, "shipments.track.manage");
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const installed = await shipmentsTablesInstalled(client);
  if (!installed) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Shipments", body: "<p>Shipment tracking tables are not installed yet — migration 0074 has not landed.</p>" }) };
  }
  let engine;
  try {
    engine = await loadShipmentsEngine();
  } catch (err) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Shipments", body: `<p class="error">${escapeHtml(err.message)}</p>` }) };
  }
  const statusFilter = url.searchParams.get("status") || "";
  const carrierFilter = url.searchParams.get("carrier") || "";
  const conditions = ["s.org_id = $1"];
  const params = [orgId];
  if (statusFilter) { params.push(statusFilter); conditions.push(`f.status = $${params.length}`); }
  if (carrierFilter) { params.push(carrierFilter); conditions.push(`f.carrier = $${params.length}`); }
  const { rows: fulfillments } = await client.query(
    `SELECT f.id, f.order_id, f.status, f.tracking_number, f.carrier, f.shipped_at, f.delivered_at, f.created_at,
            o.order_number, s.name AS store_name
       FROM fulfillments f
       JOIN merchant_orders o ON o.id = f.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY f.created_at DESC LIMIT 50`,
    params,
  );
  const ids = fulfillments.map((f) => f.id);
  const eventsByFulfillment = {};
  const casesByFulfillment = {};
  if (ids.length > 0) {
    const { rows: events } = await client.query(
      `SELECT fulfillment_id, event_type, location, occurred_at, source, carrier_event_id
         FROM tracking_events WHERE fulfillment_id = ANY($1) ORDER BY occurred_at ASC`,
      [ids],
    );
    for (const e of events) (eventsByFulfillment[e.fulfillment_id] ??= []).push(e);
    const { rows: cases } = await client.query(
      `SELECT fulfillment_id, id, reason, status, attempt_count, max_attempts, sla_due_at
         FROM shipment_ndr_cases
        WHERE org_id = $1 AND fulfillment_id = ANY($2) AND status NOT IN ('rma', 'returned_to_origin')`,
      [orgId, ids],
    );
    for (const c of cases) casesByFulfillment[c.fulfillment_id] = c;
  }
  const { rows: carriers } = await client.query(
    "SELECT code, name, kind, status FROM shipment_carriers WHERE org_id = $1 ORDER BY code",
    [orgId],
  );
  const { rows: statuses } = await client.query(
    "SELECT DISTINCT f.status FROM fulfillments f JOIN merchant_orders o ON o.id = f.order_id JOIN stores s ON s.id = o.store_id WHERE s.org_id = $1 ORDER BY f.status",
    [orgId],
  );
  const carrierOptions = ["test", ...carriers.map((c) => c.code)];
  const eventOptions = engine.TRACKING_EVENT_TYPES ?? [];
  const ndrEngine = await loadNdrEngine().catch(() => null);
  const reasonOptions = ndrEngine?.NDR_REASONS ?? [];
  const timeline = (f) => {
    const events = eventsByFulfillment[f.id] ?? [];
    if (events.length === 0) return `<span class="muted">No tracking updates yet.</span>`;
    return `<ul>${events.map((e) => `<li>${escapeHtml(e.event_type)}${e.location ? ` — ${escapeHtml(e.location)}` : ""} — ${escapeHtml(new Date(e.occurred_at).toLocaleString())} (${escapeHtml(e.source ?? "manual")})</li>`).join("")}</ul>`;
  };
  const ndrNotice = (f) => {
    const c = casesByFulfillment[f.id];
    if (!c) return "—";
    const label = reasonOptions.find((r) => r.reason === c.reason)?.label ?? c.reason;
    return `<strong>NDR: ${escapeHtml(label)}</strong> (${escapeHtml(c.status)} · ${c.attempt_count}/${c.max_attempts} contacts) — see <a href="/admin/shipments/ndr">NDR queue</a>`;
  };
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>Shipments are fulfilments: the tracking number, carrier and journey live on the fulfilment row. Recording a tracking number queues the first customer message (tracking_id_shared); recording an event queues the per-transition message. Messages are queued, never claimed as delivered.</p>
<form method="get"><label>Status <select name="status"><option value="">all</option>${statuses.map((s) => `<option value="${escapeHtml(s.status)}"${s.status === statusFilter ? " selected" : ""}>${escapeHtml(s.status)}</option>`).join("")}</select></label> <label>Carrier <select name="carrier"><option value="">all</option>${carrierOptions.map((c) => `<option value="${escapeHtml(c)}"${c === carrierFilter ? " selected" : ""}>${escapeHtml(c)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${fulfillments.length === 0 ? "<p>No shipments yet.</p>" : table(["Order", "Tracking", "Carrier", "Status", "Timeline", "NDR", "Record"], fulfillments.map((f) => [
  escapeHtml(f.order_number),
  escapeHtml(f.tracking_number ?? "—"),
  escapeHtml(f.carrier ?? "—"),
  escapeHtml(f.status),
  timeline(f),
  ndrNotice(f),
  `<form method="post" action="/admin/shipments/${f.id}/tracking"><label>Tracking <input name="tracking_number" value="${escapeHtml(f.tracking_number ?? "")}" size="16" required></label> <label>Carrier <select name="carrier">${carrierOptions.map((c) => `<option value="${escapeHtml(c)}"${c === f.carrier ? " selected" : ""}>${escapeHtml(c)}</option>`).join("")}</select></label> <button type="submit">Set tracking</button></form>
   <form method="post" action="/admin/shipments/${f.id}/events"><label>Event <select name="event_type">${eventOptions.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("")}</select></label> <label>Location <input name="location" size="12"></label> <label>Carrier event id <input name="carrier_event_id" size="12"></label> <label>NDR reason <select name="ndr_reason"><option value="">—</option>${reasonOptions.map((r) => `<option value="${escapeHtml(r.reason)}">${escapeHtml(r.label)}</option>`).join("")}</select></label> <button type="submit">Record event</button></form>`,
]))}
<p>Registered carriers: ${carriers.length === 0 ? "none — the built-in test carrier needs no row." : carriers.map((c) => `${escapeHtml(c.code)} (${escapeHtml(c.kind)} · ${escapeHtml(c.status)})`).join(", ")}</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Shipments", body }) };
}

/** GET /admin/shipments/ndr — the open NDR queue with contact + resolve actions. */
async function ndrQueuePage(client, orgId, url, { memberId = null } = {}, error = null, note = null) {
  const denied = await gateShipmentsView(client, orgId, memberId, "shipments.ndr.manage");
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const installed = await shipmentsTablesInstalled(client);
  if (!installed) {
    return { status: 200, html: renderAdminPage({ orgName, title: "NDR queue", body: "<p>Shipment tracking tables are not installed yet — migration 0074 has not landed.</p>" }) };
  }
  let engine;
  try {
    engine = await loadNdrEngine();
  } catch (err) {
    return { status: 200, html: renderAdminPage({ orgName, title: "NDR queue", body: `<p class="error">${escapeHtml(err.message)}</p>` }) };
  }
  const statusFilter = url.searchParams.get("status") || "";
  const status = engine.NDR_STATUSES.includes(statusFilter) ? statusFilter : null;
  const cases = await engine.listNdrCases(client, orgId, {
    status,
    limit: 100,
  });
  const orderIds = [...new Set(cases.map((c) => c.orderId))];
  const orderNumbers = {};
  if (orderIds.length > 0) {
    const { rows } = await client.query(
      "SELECT id, order_number FROM merchant_orders WHERE id = ANY($1)",
      [orderIds],
    );
    for (const r of rows) orderNumbers[r.id] = r.order_number;
  }
  const attemptsByCase = {};
  if (cases.length > 0) {
    const { rows } = await client.query(
      `SELECT case_id, direction, channel, template, status, note, created_at
         FROM ndr_attempts WHERE case_id = ANY($1) ORDER BY created_at DESC LIMIT 200`,
      [cases.map((c) => c.id)],
    );
    for (const a of rows) (attemptsByCase[a.case_id] ??= []).push(a);
  }
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}${note ? `<p>${escapeHtml(note)}</p>` : ""}
<p>Non-delivery cases: one open case per shipment, 48h SLA, at most 3 customer contacts — then the case stays open for the owner. A customer reply is recorded, never auto-interpreted: the owner moves the case with an explicit resolve action. Resolving to rescheduled / address corrected / refused needs the case to be customer_contacted first (contact the customer first); resolving to RMA needs refused.</p>
<form method="get"><label>Status <select name="status"><option value="">open + closed</option>${engine.NDR_STATUSES.map((s) => `<option value="${escapeHtml(s)}"${s === statusFilter ? " selected" : ""}>${escapeHtml(s)}</option>`).join("")}</select></label> <button type="submit">Filter</button></form>
${cases.length === 0 ? "<p>No NDR cases yet.</p>" : table(["Order", "Reason", "Status", "Attempts", "SLA due", "Escalated", "History", "Actions"], cases.map((c) => {
  const label = engine.NDR_REASONS.find((r) => r.reason === c.reason)?.label ?? c.reason;
  const attempts = attemptsByCase[c.id] ?? [];
  const terminal = engine.NDR_TERMINAL_STATUSES.includes(c.status);
  return [
    escapeHtml(orderNumbers[c.orderId] ?? c.orderId.slice(0, 8)),
    escapeHtml(label),
    escapeHtml(c.status),
    `${c.attemptCount}/${c.maxAttempts}`,
    c.slaDueAt ? escapeHtml(new Date(c.slaDueAt).toISOString().slice(0, 16).replace("T", " ")) : "—",
    c.escalatedAt ? escapeHtml(new Date(c.escalatedAt).toISOString().slice(0, 16).replace("T", " ")) : "—",
    attempts.length === 0 ? "—" : `<ul>${attempts.slice(0, 3).map((a) => `<li>${escapeHtml(a.direction)} ${escapeHtml(a.channel)} — ${escapeHtml(a.status)}${a.note ? ` — ${escapeHtml(a.note.slice(0, 80))}` : ""}</li>`).join("")}</ul>`,
    terminal
      ? "Closed."
      : `<form method="post" action="/admin/shipments/ndr/${c.id}/contact" style="display:inline"><button type="submit">Contact customer</button></form>
       <form method="post" action="/admin/shipments/ndr/${c.id}/resolve"><label>Resolve <select name="action">${engine.NDR_RESOLVE_ACTIONS.map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join("")}</select></label> <label>Note <input name="note" size="20"></label> <button type="submit">Resolve</button></form>`,
  ];
}))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "NDR queue", body }) };
}

/** POST /admin/shipments/:id/tracking — record the tracking number + carrier. RBAC: shipments.track.manage. */
async function shipmentTrackingRoute(client, orgId, { fulfillmentId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "shipments.track.manage");
  if (denied) return denied;
  try {
    const engine = await loadShipmentsEngine();
    const trackingNumber = (form.get("tracking_number") ?? "").trim();
    const carrier = (form.get("carrier") ?? "").trim();
    if (!trackingNumber) throw shipmentsError("invalid_tracking_number", "a tracking number is required");
    if (!carrier) throw shipmentsError("invalid_carrier", "a carrier is required");
    const result = await engine.recordTrackingId(client, orgId, { fulfillmentId, trackingNumber, carrier });
    await writeAdminAudit(client, { orgId, memberId, entityType: "fulfillment", entityId: fulfillmentId, action: "shipment_tracking_recorded", details: { trackingNumber, carrier, notified: result.notified === true, channel: result.channel ?? null }, traceId });
    return { status: 303, redirect: "/admin/shipments" };
  } catch (err) {
    return shipmentsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/shipments/:id/events — record one manual tracking event. RBAC: shipments.track.manage. */
async function shipmentEventRoute(client, orgId, { fulfillmentId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "shipments.track.manage");
  if (denied) return denied;
  try {
    const engine = await loadShipmentsEngine();
    const eventType = (form.get("event_type") ?? "").trim();
    if (!eventType) throw shipmentsError("invalid_event_type", "an event type is required");
    const location = (form.get("location") ?? "").trim() || null;
    const carrierEventId = (form.get("carrier_event_id") ?? "").trim() || null;
    const ndrReason = (form.get("ndr_reason") ?? "").trim() || null;
    const result = await engine.recordTrackingEvent(client, orgId, {
      fulfillmentId,
      eventType,
      location,
      carrierEventId,
      source: "manual",
      ndrReason,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "fulfillment", entityId: fulfillmentId, action: "shipment_event_recorded", details: { eventType, location, carrierEventId, deduped: result.deduped === true }, traceId });
    return { status: 303, redirect: "/admin/shipments" };
  } catch (err) {
    return shipmentsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/shipments/ndr/:caseId/contact — contact the customer about an open NDR case. RBAC: shipments.ndr.manage. */
async function ndrContactRoute(client, orgId, { caseId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "shipments.ndr.manage");
  if (denied) return denied;
  try {
    const engine = await loadNdrEngine();
    const result = await engine.contactNdrCustomer(client, orgId, { caseId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "shipment_ndr_case", entityId: caseId, action: "ndr_customer_contacted", details: { attemptNo: result.attempt.attemptNo, notified: result.notified.notified === true, channel: result.notified.channel ?? null }, traceId });
    return { status: 303, redirect: "/admin/shipments/ndr" };
  } catch (err) {
    return ndrQueuePage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

/** POST /admin/shipments/ndr/:caseId/resolve — resolve an NDR case with an explicit action. RBAC: shipments.ndr.manage. */
async function ndrResolveRoute(client, orgId, { caseId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "shipments.ndr.manage");
  if (denied) return denied;
  try {
    const engine = await loadNdrEngine();
    const action = (form.get("action") ?? "").trim();
    if (!action) throw shipmentsError("invalid_ndr_action", "a resolve action is required");
    const note = (form.get("note") ?? "").trim() || null;
    const result = await engine.resolveNdrCase(client, orgId, { caseId, action, note });
    await writeAdminAudit(client, { orgId, memberId, entityType: "shipment_ndr_case", entityId: caseId, action: `ndr_case_${action}`, details: { note }, traceId });
    return { status: 303, redirect: "/admin/shipments/ndr" };
  } catch (err) {
    return ndrQueuePage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// --- Wave 0075 (Builder C): Telegram bot + channel monitoring admin page + RBAC ---
//
// Sections: bot status, bound owner chats, monitored channels,
// product mentions (parsed fields labelled parsed_*, stock only
// from a recorded source — never guessed), command audit log, and
// telegram listings. All data comes from real rows only.
//
// Record-keeping reads/writes here are direct SQL against the
// design-note schema, exactly like the roles page's direct
// role_permissions reads and the WhatsApp funnel-toggle read.
// There is NO design-note engine function for these CRUD writes
// (the engine owns sendTelegramMessage, the mention parser and
// the update poller — Builder A, telegram.mjs /
// telegram-monitor.mjs), so no engine call is
// invented here. Publishing is deliberately NOT a route: a
// listing is published only through the existing approval flow
// (ai-manager requestApproval / decideApproval / executePlan).
// Import-draft creates a DRAFT catalog product only (never a
// published listing, never an order) and opens a pending
// approval for it — the draft stays a draft until that approval
// is decided elsewhere.
//
// The bot token is never rendered and never accepted as
// plaintext: the register form takes a vault:// ref only.
// If the telegram tables are not installed, the page renders its sections
// with a pending notice (same pattern as the WhatsApp page
// before migration 0072) and every write fails closed with
// code telegram_tables_not_installed.

const TELEGRAM_TABLES = [
  "telegram_bots",
  "telegram_chats",
  "telegram_commands",
  "telegram_monitored_channels",
  "telegram_product_mentions",
  "telegram_listings",
];

function telegramError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function telegramTablesInstalled(client) {
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = ANY ($1::text[])`,
    [TELEGRAM_TABLES],
  );
  return rows.length === TELEGRAM_TABLES.length;
}

async function requireTelegramTables(client) {
  if (!(await telegramTablesInstalled(client))) {
    throw telegramError(
      "telegram_tables_not_installed",
      "Telegram data tables are not installed yet (migration 0075 pending) — nothing was written.",
    );
  }
}

async function requireTelegramStore(client, orgId, storeId) {
  if (!UUID_RE.test(storeId ?? "")) throw telegramError("invalid_store", "a valid store is required — pick the store for the draft product");
  const { rows: [store] } = await client.query("SELECT id, name FROM stores WHERE id = $1 AND org_id = $2", [storeId, orgId]);
  if (!store) throw telegramError("invalid_store", "no such store in this org");
  return store;
}

/** GET /admin/telegram — bot, bound chats, channels, mentions, command log, listings. */
async function telegramPage(client, orgId, url, error = null, note = null) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const installed = await telegramTablesInstalled(client);
  const pendingNotice = installed
    ? ""
    : "<p><strong>Telegram data tables are not installed yet</strong> (migration 0075 pending) — the bot, chats, channels, mentions, command log and listings below will appear once they land. The page and its forms are shown now; writes are refused until then.</p>";
  let bot = null;
  let chats = [];
  let channels = [];
  let mentions = [];
  let commands = [];
  let listings = [];
  if (installed) {
    ({ rows: [bot] } = await client.query(
      "SELECT username, status, last_update_id, updated_at FROM telegram_bots WHERE org_id = $1",
      [orgId],
    ));
    ({ rows: chats } = await client.query(
      `SELECT id, telegram_chat_id, conversation_id, bound_by, status, bound_at FROM telegram_chats
       WHERE org_id = $1 ORDER BY bound_at DESC LIMIT 50`,
      [orgId],
    ));
    ({ rows: channels } = await client.query(
      `SELECT id, channel_id, title, status, added_at FROM telegram_monitored_channels
       WHERE org_id = $1 ORDER BY added_at DESC LIMIT 50`,
      [orgId],
    ));
    ({ rows: mentions } = await client.query(
      `SELECT m.id, m.raw_text, m.parsed_name, m.parsed_sku, m.parsed_price_minor, m.parsed_currency,
              m.match_kind, m.matched_product_id, m.stock_status, m.stock_checked_at, m.stock_source,
              m.created_at, c.channel_id, c.title AS channel_title, p.name AS matched_name
       FROM telegram_product_mentions m
       JOIN telegram_monitored_channels c ON c.id = m.channel_id
       LEFT JOIN products p ON p.id = m.matched_product_id
       WHERE m.org_id = $1 ORDER BY m.created_at DESC LIMIT 50`,
      [orgId],
    ));
    ({ rows: commands } = await client.query(
      `SELECT command, intent, executed, reply, created_at FROM telegram_commands
       WHERE org_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [orgId],
    ));
    ({ rows: listings } = await client.query(
      `SELECT l.channel, l.status, l.listed_at, l.created_at, p.name AS product_name, s.name AS store_name
       FROM telegram_listings l
       JOIN products p ON p.id = l.product_id
       JOIN stores s ON s.id = l.store_id
       WHERE l.org_id = $1 ORDER BY l.created_at DESC LIMIT 50`,
      [orgId],
    ));
  }
  const botLine = !bot
    ? "Bot: <strong>not_configured</strong> — no bot is registered for this org yet."
    : `Bot: <strong>${escapeHtml(bot.username ?? "—")}</strong> — status <strong>${escapeHtml(bot.status)}</strong>. The token is stored as a vault:// ref only; this page never shows a token value.`;
  const storeOptions = stores.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");
  const body = `
${error ? `<p><strong>Error:</strong> ${escapeHtml(error)}</p>` : ""}
${note ? `<p>${escapeHtml(note)}</p>` : ""}
${pendingNotice}
<h3>Bot status</h3>
<p>${botLine}</p>
<p>To connect a bot: in Telegram, open @BotFather, send /newbot, follow its steps, then copy the token it gives you into the vault — never paste a raw token here. This page never shows a token value. The bot also needs a webhook URL set (or the poller runs as fallback) — Harshal-side.</p>
<form method="post" action="/admin/telegram/bot"><label>Bot username <input name="username" placeholder="my_shop_bot" required></label> <label>Token ref <input name="token_ref" value="vault://telegram/bot-token" size="28" required></label> <button type="submit">Register / update bot</button></form>
<h3>Bound owner chat</h3>
${table(["Telegram chat id", "Conversation", "Bound by", "Status", "Bound at", ""], chats.map((c) => [
  escapeHtml(c.telegram_chat_id),
  c.conversation_id ? `<a href="/admin/chat?conversation=${escapeHtml(c.conversation_id)}">Open conversation</a>` : "—",
  escapeHtml(c.bound_by ?? "—"),
  escapeHtml(c.status),
  escapeHtml(new Date(c.bound_at).toISOString().slice(0, 10)),
  c.status === "active"
    ? `<form method="post" action="/admin/telegram/chats/${c.id}/revoke" style="display:inline"><button type="submit">Revoke</button></form>`
    : "",
]))}
<form method="post" action="/admin/telegram/chats/bind"><label>Telegram chat id <input name="telegram_chat_id" placeholder="123456789" required></label> <label>Bound by (optional) <input name="bound_by" placeholder="owner"></label> <button type="submit">Bind owner chat</button></form>
<p>Binding creates one owner conversation (titled “Telegram”) for the chat; the owner’s commands in that chat run through the same single brain as /admin/chat. Revoking stops the chat from issuing commands — the conversation itself is kept.</p>
<h3>Monitored channels</h3>
${table(["Channel id", "Title", "Status", "Why not monitored", "Added", ""], channels.map((c) => [
  escapeHtml(c.channel_id),
  escapeHtml(c.title ?? "—"),
  escapeHtml(c.status),
  c.status === "active" ? "—" : "The bot must be added as an admin of the channel — a Telegram platform limit. Until then the channel is not monitored.",
  escapeHtml(new Date(c.added_at).toISOString().slice(0, 10)),
  c.status === "active"
    ? `<form method="post" action="/admin/telegram/channels/${c.id}/deactivate" style="display:inline"><button type="submit">Deactivate</button></form>`
    : `<form method="post" action="/admin/telegram/channels/${c.id}/activate" style="display:inline"><button type="submit">Activate</button></form>`,
]))}
<form method="post" action="/admin/telegram/channels"><label>Channel id <input name="channel_id" placeholder="@launch_channel or -1001234567890" required></label> <label>Title (optional) <input name="title" size="30"></label> <button type="submit">Add channel</button></form>
<p>A channel added here starts as <code>not_added</code> — it is not monitored until it is activated, and activation only works once the bot is an admin of that channel. Channels the bot is not added to cannot be monitored at all (no userbot sessions).</p>
<h3>Mentions</h3>
${table(["Channel", "Parsed name", "Parsed SKU", "Parsed price", "Match", "Matched product", "Stock status", "Stock source", "Stock checked", ""], mentions.map((m) => [
  escapeHtml(m.channel_title ?? m.channel_id),
  escapeHtml(m.parsed_name ?? "—"),
  escapeHtml(m.parsed_sku ?? "—"),
  m.parsed_price_minor !== null && m.parsed_price_minor !== undefined && m.parsed_currency
    ? escapeHtml(formatPrice(Number(m.parsed_price_minor), m.parsed_currency))
    : "unknown",
  escapeHtml(m.match_kind),
  m.matched_name ? escapeHtml(m.matched_name) : "—",
  escapeHtml(m.stock_status),
  escapeHtml(m.stock_source ?? "unknown — no stock check recorded"),
  m.stock_checked_at ? escapeHtml(new Date(m.stock_checked_at).toISOString().slice(0, 10)) : "never checked",
  !m.matched_product_id
    ? `<form method="post" action="/admin/telegram/mentions/${m.id}/import-draft" style="display:inline"><label>Store <select name="store_id">${storeOptions}</select></label> <button type="submit">Import as draft product</button></form>`
    : "",
]))}
<p>Parsed fields are labelled <code>parsed_*</code> — they are what the parser read from the post, not catalog facts. Matching is conservative: an exact SKU or exact case-insensitive name match only; anything else stays <code>none</code>. Stock comes only from catalog inventory or a verified supplier check — a launch post is a lead, never a stock fact, so unknown stays unknown. Import creates a <strong>draft</strong> product on the chosen store and opens a pending approval; it never publishes a listing and never orders anything.</p>
<h3>Command audit log</h3>
${table(["Command", "Intent", "Executed", "Reply (excerpt)", "When"], commands.map((c) => [
  escapeHtml(c.command),
  escapeHtml(c.intent ?? "—"),
  c.executed ? "yes" : "no",
  escapeHtml((c.reply ?? "—").slice(0, 120)),
  escapeHtml(new Date(c.created_at).toISOString().slice(0, 10)),
]))}
<h3>Listings</h3>
${table(["Product", "Store", "Channel", "Status", "Listed at"], listings.map((l) => [
  escapeHtml(l.product_name),
  escapeHtml(l.store_name),
  escapeHtml(l.channel),
  escapeHtml(l.status),
  l.listed_at ? escapeHtml(new Date(l.listed_at).toISOString().slice(0, 10)) : "—",
]))}
<p>Publishing happens only through the approval flow — there is no publish button on this page. A listing row appears here only when the approved plan executes it; a draft is never a published listing.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Telegram", body }) };
}

/** POST /admin/telegram/bot — register/update the bot (vault:// token ref only). RBAC: telegram.manage. */
async function telegramBotRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const username = (form.get("username") ?? "").trim().replace(/^@/, "");
    if (!username || username.length > 100) throw telegramError("invalid_username", "bot username is required (max 100 characters)");
    const tokenRef = (form.get("token_ref") ?? "").trim() || null;
    if (tokenRef === null) throw telegramError("invalid_token_ref", "token_ref is required — paste a vault:// ref, never a raw token");
    if (!tokenRef.startsWith("vault://")) {
      throw telegramError(
        "telegram_plaintext_token_refused",
        "token_ref must be a vault:// ref — a plaintext token is refused and never stored",
      );
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO telegram_bots (org_id, username, token_ref, status)
       VALUES ($1, $2, $3, 'connected')
       ON CONFLICT (org_id) DO UPDATE SET username = EXCLUDED.username, token_ref = EXCLUDED.token_ref,
         status = 'connected', updated_at = now()
       RETURNING id`,
      [orgId, username, tokenRef],
    );
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_bot", entityId: row.id, action: "telegram_bot_registered", details: { username }, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/telegram/chats/bind — bind an owner Telegram chat to a new owner conversation. RBAC: telegram.manage. */
async function telegramChatBindRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const telegramChatId = (form.get("telegram_chat_id") ?? "").trim();
    if (!telegramChatId || telegramChatId.length > 100) throw telegramError("invalid_chat_id", "telegram_chat_id is required (max 100 characters)");
    const boundBy = (form.get("bound_by") ?? "").trim() || "owner";
    const { rows: [conversation] } = await client.query(
      "INSERT INTO owner_conversations (org_id, title) VALUES ($1, 'Telegram') RETURNING id",
      [orgId],
    );
    const { rows: [row] } = await client.query(
      `INSERT INTO telegram_chats (org_id, telegram_chat_id, conversation_id, bound_by, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (org_id, telegram_chat_id) DO UPDATE SET status = 'active', bound_by = EXCLUDED.bound_by, bound_at = now()
       RETURNING id, conversation_id`,
      [orgId, telegramChatId, conversation.id, boundBy],
    );
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_chat", entityId: row.id, action: "telegram_chat_bound", details: { telegramChatId, conversationId: row.conversation_id }, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/telegram/chats/:id/revoke — revoke a bound chat. RBAC: telegram.manage. */
async function telegramChatRevokeRoute(client, orgId, { chatId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const { rows: [row] } = await client.query(
      "UPDATE telegram_chats SET status = 'revoked' WHERE id = $1 AND org_id = $2 AND status = 'active' RETURNING id",
      [chatId, orgId],
    );
    if (!row) throw telegramError("chat_not_found", "no such active bound chat in this org");
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_chat", entityId: chatId, action: "telegram_chat_revoked", details: {}, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/telegram/channels — add a channel to monitor (starts not_added). RBAC: telegram.manage. */
async function telegramChannelAddRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const channelId = (form.get("channel_id") ?? "").trim();
    if (!channelId || channelId.length > 200) throw telegramError("invalid_channel_id", "channel_id is required (max 200 characters)");
    const title = (form.get("title") ?? "").trim() || null;
    const { rows: [row] } = await client.query(
      `INSERT INTO telegram_monitored_channels (org_id, channel_id, title, status)
       VALUES ($1, $2, $3, 'not_added')
       ON CONFLICT (org_id, channel_id) DO NOTHING RETURNING id`,
      [orgId, channelId, title],
    );
    if (!row) throw telegramError("channel_exists", "that channel is already added for this org");
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_monitored_channel", entityId: row.id, action: "telegram_channel_added", details: { channelId }, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/telegram/channels/:id/activate — mark a channel monitored. RBAC: telegram.manage. */
async function telegramChannelActivateRoute(client, orgId, { channelId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const { rows: [row] } = await client.query(
      "UPDATE telegram_monitored_channels SET status = 'active' WHERE id = $1 AND org_id = $2 RETURNING id",
      [channelId, orgId],
    );
    if (!row) throw telegramError("channel_not_found", "no such monitored channel in this org");
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_monitored_channel", entityId: channelId, action: "telegram_channel_activated", details: {}, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/telegram/channels/:id/deactivate — stop monitoring a channel. RBAC: telegram.manage. */
async function telegramChannelDeactivateRoute(client, orgId, { channelId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const { rows: [row] } = await client.query(
      "UPDATE telegram_monitored_channels SET status = 'disabled' WHERE id = $1 AND org_id = $2 RETURNING id",
      [channelId, orgId],
    );
    if (!row) throw telegramError("channel_not_found", "no such monitored channel in this org");
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_monitored_channel", entityId: channelId, action: "telegram_channel_deactivated", details: {}, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/telegram/mentions/:id/import-draft — import an unmatched mention as a DRAFT product + pending approval. RBAC: telegram.manage.
 *  Delegates to the engine (telegram-monitor.mjs createImportDraft) so the
 *  admin page and the API share one implementation. Never publishes a
 *  listing and never orders anything: the product stays status 'draft'
 *  until a separate approval decides it. */
async function telegramMentionImportDraftRoute(client, orgId, { mentionId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "telegram.manage");
  if (denied) return denied;
  try {
    await requireTelegramTables(client);
    const store = await requireTelegramStore(client, orgId, form.get("store_id") ?? "");
    const { product, approval } = await createImportDraft(client, orgId, { mentionId, storeId: store.id });
    await writeAdminAudit(client, { orgId, memberId, entityType: "telegram_product_mention", entityId: mentionId, action: "telegram_mention_import_draft", details: { productId: product.id, approvalId: approval.id, storeId: store.id }, traceId });
    return { status: 303, redirect: "/admin/telegram" };
  } catch (err) {
    return telegramPage(client, orgId, { searchParams: new URLSearchParams() }, err.message);
  }
}

/** POST /admin/roles — create a role. RBAC: roles.manage. */
async function createRoleRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "roles.manage");
  if (denied) return denied;
  try {
    const role = await createRole(client, orgId, { name: form.get("name") ?? "", description: (form.get("description") ?? "").trim() || null });
    await writeAdminAudit(client, { orgId, memberId, entityType: "owner_role", entityId: role.id, action: "role_created", details: { name: role.name }, traceId });
    return { status: 303, redirect: "/admin/roles" };
  } catch (err) {
    return rolesPage(client, orgId, err.message);
  }
}

/** POST /admin/roles/:id/permissions — grant a permission. RBAC: roles.manage. */
async function grantPermissionRoute(client, orgId, { roleId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "roles.manage");
  if (denied) return denied;
  try {
    const permission = form.get("permission") ?? "";
    await grantPermission(client, orgId, roleId, permission);
    await writeAdminAudit(client, { orgId, memberId, entityType: "owner_role", entityId: roleId, action: "role_permission_granted", details: { permission }, traceId });
    return { status: 303, redirect: "/admin/roles" };
  } catch (err) {
    return rolesPage(client, orgId, err.message);
  }
}

/** POST /admin/roles/:id/permissions/:permission/revoke — revoke a permission. RBAC: roles.manage. */
async function revokePermissionRoute(client, orgId, { roleId, permission, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "roles.manage");
  if (denied) return denied;
  try {
    await revokePermission(client, orgId, roleId, permission);
    await writeAdminAudit(client, { orgId, memberId, entityType: "owner_role", entityId: roleId, action: "role_permission_revoked", details: { permission }, traceId });
    return { status: 303, redirect: "/admin/roles" };
  } catch (err) {
    return rolesPage(client, orgId, err.message);
  }
}

/** POST /admin/roles/:id/assign — assign the role to a member. RBAC: roles.manage. */
async function assignRoleRoute(client, orgId, { roleId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "roles.manage");
  if (denied) return denied;
  try {
    const assigneeId = form.get("member_id") ?? "";
    await assignRole(client, orgId, assigneeId, roleId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "owner_role", entityId: roleId, action: "role_assigned", details: { assigneeId }, traceId });
    return { status: 303, redirect: "/admin/roles" };
  } catch (err) {
    return rolesPage(client, orgId, err.message);
  }
}

/** POST /admin/roles/:id/unassign/:memberId — remove the role from a member. RBAC: roles.manage. */
async function unassignRoleRoute(client, orgId, { roleId, assigneeId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, "roles.manage");
  if (denied) return denied;
  try {
    await unassignRole(client, orgId, assigneeId, roleId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "owner_role", entityId: roleId, action: "role_unassigned", details: { assigneeId }, traceId });
    return { status: 303, redirect: "/admin/roles" };
  } catch (err) {
    return rolesPage(client, orgId, err.message);
  }
}

// --- Wave 0064, Advanced modules: PIM / Merchandising / SaaS billing /
// --- API keys / Partners / App marketplace admin surface.
//
// All reads are org-scoped (the handleAdmin transaction carries
// app.org_id). Every POST route enforces its RBAC permission with
// denyWithoutPermission first — owners always pass, a member
// without the permission gets 403 (never 404: the dispatch regexes
// below match the path before the permission check runs, so a
// denied member proves the route exists). No route here calls
// recordBillingEvent with subscription/invoice event names: the
// 0057 CHECK on p2_billing_events admits only the five original
// events, and the billing record itself is authoritative until a
// later migration widens it. No real charge is ever attempted:
// invoice "record paid" only records an owner-confirmed payment
// with a test-provider reference. Raw API keys and partner tokens
// are rendered ONCE, on the success page that minted them, and
// never again; lists show prefixes only, never hashes.

const W64_PERMISSIONS = {
  pim: "pim.manage",
  merch: "merch.manage",
  saasBilling: "saas.billing.manage",
  saasTenants: "saas.tenants.manage",
  apiKeys: "api.keys.manage",
  kyc: "kyc.manage",
  partner: "partner.manage",
};

async function gateW64View(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

function w64Int(form, name, { min = null } = {}) {
  const raw = (form.get(name) ?? "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n)) return null;
  if (min !== null && n < min) return null;
  return n;
}

function w64Text(form, name) {
  const raw = (form.get(name) ?? "").trim();
  return raw === "" ? null : raw;
}

function w64Split(form, name) {
  return (form.get(name) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

function w64StoreOptions(stores, selected) {
  return stores.map((s) => `<option value="${s.id}"${s.id === selected ? " selected" : ""}>${escapeHtml(s.name)}</option>`).join("");
}

function w64ParsePimValue(valueType, raw) {
  const text = (raw ?? "").trim();
  if (valueType === "number") {
    const n = Number(text);
    return Number.isFinite(n) ? n : text;
  }
  if (valueType === "boolean") {
    if (text === "true") return true;
    if (text === "false") return false;
    return text;
  }
  return text;
}

function w64PlanOptions(selected) {
  return Object.keys(P2_TENANT_PLANS).map((p) => {
    const l = P2_TENANT_PLANS[p];
    return `<option value="${p}"${p === selected ? " selected" : ""}>${p} (${l.maxStores} stores, ${l.maxProducts} products, ${l.maxOrdersMonth} orders/mo, ${l.maxApiKeys} API keys, ${l.maxApiCallsDay} calls/day)</option>`;
  }).join("");
}

// ---------------------------------------------------------------- PIM

/** GET /admin/pim — taxonomy, attribute sets + attributes, enrichment queue, bulk edits, channel mappings. */
async function pimHubPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || null;
  if (!storeId) {
    return { status: 200, html: renderAdminPage({ orgName, title: "PIM", body: "<p>No store yet — create one first.</p>" }) };
  }
  const tree = await listTaxonomyTree(client, orgId, storeId);
  const sets = await listAttributeSets(client, orgId, storeId);
  const attrsBySet = {};
  for (const s of sets) attrsBySet[s.id] = await listAttributes(client, orgId, s.id);
  const allAttrs = sets.flatMap((s) => attrsBySet[s.id]);
  const { rows: products } = await client.query("SELECT id, name, slug FROM products WHERE store_id = $1 ORDER BY name LIMIT 50", [storeId]);
  const { rows: enrichments } = await client.query(
    `SELECT e.*, p.name AS product_name, a.key AS attribute_key
       FROM pim_enrichments e JOIN products p ON p.id = e.product_id JOIN pim_attributes a ON a.id = e.attribute_id
      WHERE e.org_id = $1 AND e.store_id = $2 ORDER BY e.created_at DESC LIMIT 20`,
    [orgId, storeId],
  );
  const { rows: bulkEdits } = await client.query(
    "SELECT * FROM pim_bulk_edits WHERE org_id = $1 AND store_id = $2 ORDER BY created_at DESC LIMIT 10",
    [orgId, storeId],
  );
  const { rows: mappings } = await client.query(
    "SELECT * FROM pim_channel_mappings WHERE org_id = $1 AND store_id = $2 ORDER BY channel",
    [orgId, storeId],
  );
  const renderTree = (nodes, depth) => nodes.map((n) => `<li>${"&nbsp;".repeat(depth * 4)}${escapeHtml(n.name)} (${escapeHtml(n.kind)} · ${escapeHtml(n.slug)})${n.children?.length ? `<ul>${renderTree(n.children, depth + 1)}</ul>` : ""}</li>`).join("");
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/pim?store=${storeId}">PIM</a> · Attribute values live per product — open a product below. Enrichment drafts are reviewed here before they ever touch a product.</p>
<form method="get"><label>Store <select name="store" onchange="this.form.submit()">${w64StoreOptions(stores, storeId)}</select></label></form>
<h3>Taxonomy</h3>
${tree.length === 0 ? "<p>No taxonomy nodes yet.</p>" : `<ul>${renderTree(tree, 0)}</ul>`}
<form method="post" action="/admin/pim/taxonomy"><input type="hidden" name="store_id" value="${storeId}"><label>Kind <select name="kind"><option value="category">category</option><option value="group">group</option></select></label> <label>Name <input name="name" required></label> <label>Slug <input name="slug" required></label> <label>Parent id (optional) <input name="parent_id"></label> <button type="submit">Create node</button></form>
<h3>Attribute sets</h3>
${table(["Set", "Status", "Attributes", ""], sets.map((s) => [
  escapeHtml(s.name),
  escapeHtml(s.status),
  attrsBySet[s.id].map((a) => `${escapeHtml(a.key)} (${escapeHtml(a.valueType)})`).join(", ") || "—",
  s.status === "draft" ? `<form method="post" action="/admin/pim/attribute-sets/${s.id}/transition" style="display:inline"><input type="hidden" name="to" value="active"><button type="submit">Activate</button></form>` : s.status === "active" ? `<form method="post" action="/admin/pim/attribute-sets/${s.id}/transition" style="display:inline"><input type="hidden" name="to" value="archived"><button type="submit">Archive</button></form>` : "",
]))}
<form method="post" action="/admin/pim/attribute-sets"><input type="hidden" name="store_id" value="${storeId}"><label>Name <input name="name" required></label> <button type="submit">Create attribute set</button></form>
<h3>Attributes</h3>
<form method="post" action="/admin/pim/attributes"><input type="hidden" name="store_id" value="${storeId}"><label>Set <select name="attribute_set_id">${sets.map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label> <label>Key <input name="key" required></label> <label>Label <input name="label" required></label> <label>Type <select name="value_type">${VALUE_TYPES.map((t) => `<option value="${t}">${t}</option>`).join("")}</select></label> <label>Enum options (comma-separated, enum only) <input name="enum_options"></label> <label><input type="checkbox" name="required" value="yes"> Required</label> <button type="submit">Create attribute</button></form>
<h3>Products</h3>
${table(["Product", "Slug", ""], products.map((p) => [escapeHtml(p.name), escapeHtml(p.slug), `<a href="/admin/pim/product/${p.id}">Attribute values</a>`]))}
<h3>Enrichment review queue</h3>
<p>Drafts come from AI suggestions or manual entry. Approve, then apply — only an approved enrichment ever writes a product attribute value.</p>
${table(["Product", "Attribute", "Drafted value", "Source", "Status", ""], enrichments.map((e) => [
  escapeHtml(e.product_name), escapeHtml(e.attribute_key), escapeHtml(JSON.stringify(e.drafted_value)), escapeHtml(e.source), escapeHtml(e.status),
  e.status === "draft" ? `<form method="post" action="/admin/pim/enrichments/${e.id}/approve" style="display:inline"><button type="submit">Approve</button></form> <form method="post" action="/admin/pim/enrichments/${e.id}/reject" style="display:inline"><button type="submit">Reject</button></form>` : e.status === "approved" ? `<form method="post" action="/admin/pim/enrichments/${e.id}/apply" style="display:inline"><button type="submit">Apply</button></form>` : "",
]))}
<form method="post" action="/admin/pim/enrichments"><input type="hidden" name="store_id" value="${storeId}"><label>Product <select name="product_id">${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Attribute <select name="attribute_id">${allAttrs.map((a) => `<option value="${a.id}">${escapeHtml(a.key)}</option>`).join("")}</select></label> <label>Drafted value <input name="drafted_value" required></label> <label>Source <select name="source"><option value="manual">manual</option><option value="ai_draft">ai_draft</option></select></label> <button type="submit">Draft enrichment</button></form>
<h3>Bulk edits</h3>
${table(["Rows", "Status", "Created", ""], bulkEdits.map((b) => [
  String((b.rows ?? []).length), escapeHtml(b.status), escapeHtml(String(b.created_at).slice(0, 19)),
  b.status === "draft" ? `<form method="post" action="/admin/pim/bulk-edits/${b.id}/apply" style="display:inline"><button type="submit">Apply</button></form> <form method="post" action="/admin/pim/bulk-edits/${b.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : "",
]))}
<p>Create a bulk edit as JSON: [{"productId": "…", "attributeId": "…", "value": "…"}]. Every row is validated up front — one bad row refuses the whole edit.</p>
<form method="post" action="/admin/pim/bulk-edits"><input type="hidden" name="store_id" value="${storeId}"><label>Rows (JSON) <input name="rows" size="60" required></label> <button type="submit">Create bulk edit</button></form>
<h3>Channel mappings</h3>
${table(["Channel", "Mappings"], mappings.map((m) => [escapeHtml(m.channel), escapeHtml(JSON.stringify(m.mappings))]))}
<form method="post" action="/admin/pim/channel-mappings"><input type="hidden" name="store_id" value="${storeId}"><label>Channel <select name="channel">${CHANNELS.map((c) => `<option value="${c}">${c}</option>`).join("")}</select></label> <label>Mappings (JSON, attribute key → channel field) <input name="mappings" size="50" required></label> <button type="submit">Save mapping</button></form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "PIM", body }) };
}

/** GET /admin/pim/product/:id — one product's attribute values. */
async function pimProductPage(client, orgId, productId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const { rows: [product] } = await client.query("SELECT p.*, s.id AS store_id FROM products p JOIN stores s ON s.id = p.store_id WHERE p.id = $1 AND s.org_id = $2", [productId, orgId]);
  if (!product) return { status: 404, html: renderAdminPage({ orgName, title: "Product not found", body: "<p>This product does not exist in your org.</p>" }) };
  const values = await getProductAttributes(client, orgId, productId);
  const sets = await listAttributeSets(client, orgId, product.store_id);
  const allAttrs = [];
  for (const s of sets) allAttrs.push(...(await listAttributes(client, orgId, s.id)));
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/pim?store=${product.store_id}">← PIM</a></p>
<p>Product: <strong>${escapeHtml(product.name)}</strong> (${escapeHtml(product.slug)})</p>
${table(["Attribute", "Type", "Value", "Variant"], values.map((v) => [escapeHtml(v.key), escapeHtml(v.valueType), escapeHtml(JSON.stringify(v.value)), v.variantId ? escapeHtml(v.variantId) : "product-level"]))}
<h3>Set a value</h3>
<form method="post" action="/admin/pim/values"><input type="hidden" name="store_id" value="${product.store_id}"><input type="hidden" name="product_id" value="${product.id}"><label>Attribute <select name="attribute_id">${allAttrs.map((a) => `<option value="${a.id}">${escapeHtml(a.key)} (${escapeHtml(a.valueType)})</option>`).join("")}</select></label> <label>Value <input name="value" required></label> <button type="submit">Set value</button></form>
<p>Values are typed: a number attribute takes a number, a boolean takes true/false, an enum takes one of its options. A value that fails the type check is refused, never coerced.</p>`;
  return { status: 200, html: renderAdminPage({ orgName, title: `PIM — ${product.name}`, body }) };
}

async function pimCreateTaxonomyRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const node = await createTaxonomyNode(client, orgId, { storeId, parentId: w64Text(form, "parent_id"), kind: form.get("kind"), name: form.get("name"), slug: form.get("slug") });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_taxonomy_nodes", entityId: node.id, action: "pim_taxonomy_created", details: { slug: node.slug }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function pimCreateSetRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const set = await createAttributeSet(client, orgId, { storeId, name: form.get("name") });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_attribute_sets", entityId: set.id, action: "pim_attribute_set_created", details: { name: set.name }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function pimSetTransitionRoute(client, orgId, { setId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  try {
    const set = await transitionAttributeSet(client, orgId, setId, form.get("to"));
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_attribute_sets", entityId: setId, action: "pim_attribute_set_transitioned", details: { to: set.status }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${set.storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function pimCreateAttributeRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const valueType = form.get("value_type");
    const attr = await createAttribute(client, orgId, {
      storeId,
      attributeSetId: form.get("attribute_set_id"),
      key: form.get("key"),
      label: form.get("label"),
      valueType,
      enumOptions: valueType === "enum" ? w64Split(form, "enum_options") : null,
      required: form.get("required") === "yes",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_attributes", entityId: attr.id, action: "pim_attribute_created", details: { key: attr.key }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function pimSetValueRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const productId = form.get("product_id");
  try {
    const { rows: [attr] } = await client.query("SELECT value_type FROM pim_attributes WHERE id = $1 AND org_id = $2", [form.get("attribute_id"), orgId]);
    if (!attr) throw new Error("no such attribute in this org");
    await setAttributeValue(client, orgId, {
      storeId: form.get("store_id"),
      productId,
      attributeId: form.get("attribute_id"),
      value: w64ParsePimValue(attr.value_type, form.get("value")),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_attribute_values", entityId: productId, action: "pim_attribute_value_set", details: { attributeId: form.get("attribute_id") }, traceId });
    return { status: 303, redirect: `/admin/pim/product/${productId}` };
  } catch (err) {
    return pimProductPage(client, orgId, productId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function pimDraftEnrichmentRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const { rows: [attr] } = await client.query("SELECT value_type FROM pim_attributes WHERE id = $1 AND org_id = $2", [form.get("attribute_id"), orgId]);
    if (!attr) throw new Error("no such attribute in this org");
    const enrichment = await draftEnrichment(client, orgId, {
      storeId,
      productId: form.get("product_id"),
      attributeId: form.get("attribute_id"),
      draftedValue: w64ParsePimValue(attr.value_type, form.get("drafted_value")),
      source: form.get("source"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_enrichments", entityId: enrichment.id, action: "pim_enrichment_drafted", details: { source: enrichment.source }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function pimEnrichmentActionRoute(client, orgId, { enrichmentId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  try {
    let row;
    if (action === "approve") row = await approveEnrichment(client, orgId, enrichmentId, { reviewedBy: memberId });
    else if (action === "reject") row = await rejectEnrichment(client, orgId, enrichmentId, { reviewedBy: memberId });
    else row = (await applyEnrichment(client, orgId, enrichmentId)).enrichment;
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_enrichments", entityId: enrichmentId, action: `pim_enrichment_${action}ed`, details: {}, traceId });
    return { status: 303, redirect: `/admin/pim?store=${row.storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function pimCreateBulkEditRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    let rows;
    try {
      rows = JSON.parse(form.get("rows") ?? "");
    } catch {
      throw new Error("rows must be valid JSON");
    }
    const bulk = await createBulkEdit(client, orgId, { storeId, rows });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_bulk_edits", entityId: bulk.id, action: "pim_bulk_edit_created", details: { rows: bulk.rows.length }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function pimBulkEditActionRoute(client, orgId, { bulkEditId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  try {
    const row = action === "apply"
      ? await applyBulkEdit(client, orgId, bulkEditId, { appliedBy: memberId })
      : await cancelBulkEdit(client, orgId, bulkEditId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_bulk_edits", entityId: bulkEditId, action: `pim_bulk_edit_${action}ed`, details: {}, traceId });
    return { status: 303, redirect: `/admin/pim?store=${row.storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function pimChannelMappingRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.pim);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    let mappings;
    try {
      mappings = JSON.parse(form.get("mappings") ?? "");
    } catch {
      throw new Error("mappings must be valid JSON");
    }
    await setChannelMapping(client, orgId, { storeId, channel: form.get("channel"), mappings });
    await writeAdminAudit(client, { orgId, memberId, entityType: "pim_channel_mappings", entityId: storeId, action: "pim_channel_mapping_set", details: { channel: form.get("channel") }, traceId });
    return { status: 303, redirect: `/admin/pim?store=${storeId}` };
  } catch (err) {
    return pimHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- Merchandising

/** GET /admin/merchandising — rules, featured collections, positions, merchandising experiments. */
async function merchHubPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || stores[0]?.id || null;
  if (!storeId) {
    return { status: 200, html: renderAdminPage({ orgName, title: "Merchandising", body: "<p>No store yet — create one first.</p>" }) };
  }
  const rules = await listRules(client, orgId, storeId);
  const featured = await listFeaturedCollections(client, orgId, storeId);
  const { rows: collections } = await client.query("SELECT id, slug, title FROM collections WHERE store_id = $1 ORDER BY title", [storeId]);
  const { rows: products } = await client.query("SELECT id, name, slug FROM products WHERE store_id = $1 ORDER BY name LIMIT 50", [storeId]);
  const { rows: positions } = await client.query(
    `SELECT cp.collection_id, cp.product_id, cp.position, c.title AS collection_title, p.name AS product_name
       FROM collection_products cp JOIN collections c ON c.id = cp.collection_id JOIN products p ON p.id = cp.product_id
      WHERE c.store_id = $1 ORDER BY c.title, cp.position ASC, p.name LIMIT 50`,
    [storeId],
  );
  const { rows: experiments } = await client.query(
    `SELECT * FROM ai_experiments WHERE org_id = $1 AND (variant_a::text LIKE '%ruleIds%' OR variant_b::text LIKE '%ruleIds%') ORDER BY created_at DESC LIMIT 20`,
    [orgId],
  );
  let evalSection = "";
  if (url.searchParams.get("evaluate") === "1") {
    try {
      const scope = url.searchParams.get("scope") || "listing";
      const productIds = (url.searchParams.get("products") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      const result = await evaluateListing(client, orgId, {
        storeId,
        scope,
        collectionId: url.searchParams.get("collection_id") || null,
        productIds,
      });
      const names = new Map(products.map((p) => [p.id, p.name]));
      evalSection = `<h3>Evaluation result</h3><p>Ordered: ${result.orderedProductIds.map((id) => escapeHtml(names.get(id) ?? id)).join(" → ") || "—"}</p>
<p>Matched rules: ${Object.entries(result.matchedRules).map(([pid, m]) => `${escapeHtml(names.get(pid) ?? pid)} → ${escapeHtml(m.action)} (rule ${escapeHtml(m.ruleId.slice(0, 8))}, priority ${m.priority})`).join("; ") || "none — no active rule matched"}</p>`;
    } catch (err) {
      evalSection = `<p class="error">${escapeHtml(err.message)}</p>`;
    }
  }
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/merchandising?store=${storeId}">Merchandising</a> · A rule moves one product in a listing: boost to the front, bury to the back, pin to an exact position. Only active rules inside their schedule window are evaluated; evaluation is first-match-wins per product.</p>
<form method="get"><label>Store <select name="store" onchange="this.form.submit()">${w64StoreOptions(stores, storeId)}</select></label></form>
<h3>Rules</h3>
${table(["Scope", "Action", "Product", "Priority", "Schedule", "Status", ""], await Promise.all(rules.map(async (r) => {
  const { rows: [p] } = await client.query("SELECT name FROM products WHERE id = $1", [r.productId]);
  const schedule = `${r.startAt ? escapeHtml(String(r.startAt).slice(0, 16)) : "—"} → ${r.endAt ? escapeHtml(String(r.endAt).slice(0, 16)) : "—"}`;
  const actions = r.status === "draft" ? `<form method="post" action="/admin/merchandising/rules/${r.id}/activate" style="display:inline"><button type="submit">Activate</button></form>` : r.status === "active" ? `<form method="post" action="/admin/merchandising/rules/${r.id}/pause" style="display:inline"><button type="submit">Pause</button></form> <form method="post" action="/admin/merchandising/rules/${r.id}/archive" style="display:inline"><button type="submit">Archive</button></form>` : r.status === "paused" ? `<form method="post" action="/admin/merchandising/rules/${r.id}/activate" style="display:inline"><button type="submit">Activate</button></form> <form method="post" action="/admin/merchandising/rules/${r.id}/archive" style="display:inline"><button type="submit">Archive</button></form>` : "";
  return [escapeHtml(r.scope), `${escapeHtml(r.action)}${r.pinPosition !== null ? ` @ ${r.pinPosition}` : ""}`, escapeHtml(p?.name ?? r.productId), String(r.priority), schedule, escapeHtml(r.status), actions];
})))}
<form method="post" action="/admin/merchandising/rules"><input type="hidden" name="store_id" value="${storeId}"><label>Scope <select name="scope">${MERCH_SCOPES.map((s) => `<option value="${s}">${s}</option>`).join("")}</select></label> <label>Action <select name="action">${MERCH_ACTIONS.map((a) => `<option value="${a}">${a}</option>`).join("")}</select></label> <label>Product <select name="product_id">${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Collection (collection scope only) <select name="collection_id"><option value="">—</option>${collections.map((c) => `<option value="${c.id}">${escapeHtml(c.title)}</option>`).join("")}</select></label> <label>Priority <input name="priority" type="number" min="0" value="100"></label> <label>Pin position <input name="pin_position" type="number" min="0"></label> <label>Start <input name="start_at" type="datetime-local"></label> <label>End <input name="end_at" type="datetime-local"></label> <button type="submit">Create rule</button></form>
<h3>Evaluate a listing</h3>
<form method="get" action="/admin/merchandising"><input type="hidden" name="store" value="${storeId}"><input type="hidden" name="evaluate" value="1"><label>Scope <select name="scope">${MERCH_SCOPES.map((s) => `<option value="${s}">${s}</option>`).join("")}</select></label> <label>Collection id (collection scope) <input name="collection_id"></label> <label>Product ids (comma-separated) <input name="products" size="60" required></label> <button type="submit">Evaluate</button></form>
${evalSection}
<h3>Featured collections</h3>
${table(["Collection", "Position", ""], featured.map((f) => [
  escapeHtml(f.collectionTitle ?? f.collectionId),
  String(f.position),
  `<form method="post" action="/admin/merchandising/featured/unset" style="display:inline"><input type="hidden" name="store_id" value="${storeId}"><input type="hidden" name="collection_id" value="${f.collectionId}"><button type="submit">Unfeature</button></form>`,
]))}
<form method="post" action="/admin/merchandising/featured"><input type="hidden" name="store_id" value="${storeId}"><label>Collection <select name="collection_id">${collections.map((c) => `<option value="${c.id}">${escapeHtml(c.title)}</option>`).join("")}</select></label> <label>Position <input name="position" type="number" min="0" value="0"></label> <button type="submit">Feature collection</button></form>
<h3>Collection positions</h3>
${table(["Collection", "Product", "Position"], positions.map((r) => [escapeHtml(r.collection_title), escapeHtml(r.product_name), String(r.position)]))}
<form method="post" action="/admin/merchandising/positions"><input type="hidden" name="store_id" value="${storeId}"><label>Collection <select name="collection_id">${collections.map((c) => `<option value="${c.id}">${escapeHtml(c.title)}</option>`).join("")}</select></label> <label>Product <select name="product_id">${products.map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join("")}</select></label> <label>Position <input name="position" type="number" min="0" value="0" required></label> <button type="submit">Set position</button></form>
<p>The product must already be a member of the collection — a non-member is refused, never silently added.</p>
<h3>Merchandising experiments</h3>
<p>A/B tests reuse the Experimentation Lab — run and conclude them at <a href="/admin/ai/experiments">/admin/ai/experiments</a>. A winner needs at least 100 visitors per variant.</p>
${table(["Experiment", "Metric", "Status", "Winner"], experiments.map((e) => [
  `<a href="/admin/ai/experiments/${e.id}">${escapeHtml(e.name)}</a>`,
  escapeHtml(e.metric), escapeHtml(e.status), e.winner ? escapeHtml(e.winner) : "—",
]))}
<form method="post" action="/admin/merchandising/experiments"><input type="hidden" name="store_id" value="${storeId}"><label>Name <input name="name" required></label> <label>Hypothesis <input name="hypothesis" size="40" required></label> <label>Rule ids A (comma-separated) <input name="rule_set_a"></label> <label>Rule ids B (comma-separated) <input name="rule_set_b"></label> <label>Traffic split B % <input name="traffic_split_b" type="number" min="0" max="100" value="50"></label> <label>Metric <select name="metric"><option value="conversion">conversion</option><option value="revenue_per_visitor">revenue_per_visitor</option><option value="click_through">click_through</option></select></label> <button type="submit">Create experiment</button></form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Merchandising", body }) };
}

async function merchCreateRuleRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const rule = await createRule(client, orgId, {
      storeId,
      collectionId: w64Text(form, "collection_id"),
      scope: form.get("scope"),
      action: form.get("action"),
      productId: form.get("product_id"),
      pinPosition: w64Int(form, "pin_position", { min: 0 }),
      priority: w64Int(form, "priority", { min: 0 }) ?? 100,
      startAt: w64Text(form, "start_at"),
      endAt: w64Text(form, "end_at"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "merch_rules", entityId: rule.id, action: "merch_rule_created", details: { scope: rule.scope, action: rule.action }, traceId });
    return { status: 303, redirect: `/admin/merchandising?store=${storeId}` };
  } catch (err) {
    return merchHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function merchRuleActionRoute(client, orgId, { ruleId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  try {
    const to = action === "activate" ? "active" : action === "pause" ? "paused" : "archived";
    const rule = await transitionRule(client, orgId, ruleId, to);
    await writeAdminAudit(client, { orgId, memberId, entityType: "merch_rules", entityId: ruleId, action: `merch_rule_${action}d`, details: {}, traceId });
    return { status: 303, redirect: `/admin/merchandising?store=${rule.storeId}` };
  } catch (err) {
    return merchHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function merchFeaturedRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    await setFeaturedCollection(client, orgId, { storeId, collectionId: form.get("collection_id"), position: w64Int(form, "position", { min: 0 }) ?? 0 });
    await writeAdminAudit(client, { orgId, memberId, entityType: "merch_featured_collections", entityId: form.get("collection_id"), action: "merch_featured_set", details: {}, traceId });
    return { status: 303, redirect: `/admin/merchandising?store=${storeId}` };
  } catch (err) {
    return merchHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function merchFeaturedUnsetRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    await unsetFeaturedCollection(client, orgId, { storeId, collectionId: form.get("collection_id") });
    await writeAdminAudit(client, { orgId, memberId, entityType: "merch_featured_collections", entityId: form.get("collection_id"), action: "merch_featured_unset", details: {}, traceId });
    return { status: 303, redirect: `/admin/merchandising?store=${storeId}` };
  } catch (err) {
    return merchHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function merchPositionRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const position = w64Int(form, "position", { min: 0 });
    if (position === null) throw new Error("position must be a non-negative integer");
    await setCollectionPosition(client, orgId, { storeId, collectionId: form.get("collection_id"), productId: form.get("product_id"), position });
    await writeAdminAudit(client, { orgId, memberId, entityType: "collection_products", entityId: form.get("collection_id"), action: "merch_collection_position_set", details: { productId: form.get("product_id"), position }, traceId });
    return { status: 303, redirect: `/admin/merchandising?store=${storeId}` };
  } catch (err) {
    return merchHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

async function merchExperimentRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.merch);
  if (denied) return denied;
  const storeId = form.get("store_id");
  try {
    const experiment = await createMerchandisingExperiment(client, orgId, {
      storeId,
      name: form.get("name"),
      hypothesis: form.get("hypothesis"),
      ruleSetA: w64Split(form, "rule_set_a"),
      ruleSetB: w64Split(form, "rule_set_b"),
      trafficSplitB: w64Int(form, "traffic_split_b", { min: 0 }) ?? 50,
      metric: form.get("metric") || "conversion",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_experiments", entityId: experiment.id, action: "merch_experiment_created", details: { name: experiment.name }, traceId });
    return { status: 303, redirect: `/admin/merchandising?store=${storeId}` };
  } catch (err) {
    return merchHubPage(client, orgId, { searchParams: new URLSearchParams(`store=${storeId}`) }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- SaaS billing

/** GET /admin/saas — tenancy, subscriptions, invoices, KYC, usage metering. */
async function saasHubPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const tenants = await listTenants(client, orgId);
  const provisioned = await listProvisionedTenants(client, orgId);
  const limitsByTenant = {};
  for (const t of tenants) {
    const { rows: [limits] } = await client.query("SELECT * FROM p2_tenant_limits WHERE tenant_id = $1", [t.id]);
    limitsByTenant[t.id] = limits ?? null;
  }
  const subscriptions = await listSubscriptions(client, orgId, {});
  const invoices = await listInvoices(client, orgId, {});
  const { rows: kycCases } = await client.query("SELECT * FROM saas_kyc_cases WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20", [orgId]);
  const usage = (await listUsageDaily(client, orgId, {})).slice(-14);
  const events = await listBillingEvents(client, orgId, { limit: 10 });
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/saas">SaaS Billing</a> · Provider is always test — no real charge is ever attempted here. An invoice is marked paid only on explicit owner confirmation with a test-provider reference, and that confirmation is audited.</p>
<h3>This org's tenancy</h3>
${tenants.length === 0 ? "<p>This org is not itself a tenant.</p>" : table(["Slug", "Plan", "Status", "Stores", "Products", "Orders/mo", "API keys", "API calls/day", ""], tenants.map((t) => {
  const l = limitsByTenant[t.id];
  const actions = t.status === "active"
    ? `<form method="post" action="/admin/saas/tenants/${t.id}/suspend" style="display:inline"><button type="submit">Suspend</button></form> <form method="post" action="/admin/saas/tenants/${t.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>`
    : t.status === "suspended" ? `<form method="post" action="/admin/saas/tenants/${t.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : "";
  return [escapeHtml(t.slug), escapeHtml(t.plan), escapeHtml(t.status),
    l ? `${l.max_stores}` : "unknown", l ? `${l.max_products}` : "unknown", l ? `${l.max_orders_month}` : "unknown",
    l ? `${l.max_api_keys}` : "unknown", l ? `${l.max_api_calls_day}` : "unknown", actions];
}))}
${tenants.length > 0 ? `<h3>Change plan</h3><form method="post" action="/admin/saas/tenants/${tenants[0].id}/plan"><label>Plan <select name="plan">${w64PlanOptions(tenants[0].plan)}</select></label> <button type="submit">Change plan</button></form>` : ""}
<h3>Tenants provisioned from here</h3>
<p>Each tenant lives in its own org and manages its own plan, limits and billing in its own admin — this list is read-only here.</p>
${table(["Slug", "Plan", "Status"], provisioned.map((t) => [escapeHtml(t.slug), escapeHtml(t.plan), escapeHtml(t.status)]))}
<h3>Subscriptions</h3>
${table(["Plan", "Status", "Price", "Trial ends", "Period", ""], subscriptions.map((s) => [
  escapeHtml(s.plan), escapeHtml(s.status), formatPrice(Number(s.price_minor), s.currency),
  s.trial_ends_at ? escapeHtml(String(s.trial_ends_at).slice(0, 10)) : "—",
  `${s.current_period_start ? escapeHtml(String(s.current_period_start).slice(0, 10)) : "—"} → ${s.current_period_end ? escapeHtml(String(s.current_period_end).slice(0, 10)) : "—"}`,
  `<a href="/admin/saas/subscriptions/${s.id}">Detail</a>`,
]))}
<form method="post" action="/admin/saas/subscriptions"><label>Tenant <select name="tenant_id">${tenants.map((t) => `<option value="${t.id}">${escapeHtml(t.slug)} (${escapeHtml(t.plan)})</option>`).join("")}</select></label> <label>Plan <select name="plan">${w64PlanOptions("starter")}</select></label> <label>Trial days <input name="trial_days" type="number" min="0" value="14"></label> <label>Price (minor) <input name="price_minor" type="number" min="0" value="0" required></label> <label>Currency <input name="currency" value="USD" size="4"></label> <label>Provider ref (vault://, needed when trial is 0) <input name="provider_ref"></label> <button type="submit">Create subscription</button></form>
<h3>Invoices</h3>
${table(["Number", "Amount", "Status", "Period", ""], invoices.map((i) => [
  escapeHtml(i.number), formatPrice(Number(i.amount_minor), i.currency), escapeHtml(i.status),
  `${i.period_start ? escapeHtml(String(i.period_start).slice(0, 10)) : "—"} → ${i.period_end ? escapeHtml(String(i.period_end).slice(0, 10)) : "—"}`,
  `<a href="/admin/saas/invoices/${i.id}">Detail</a>`,
]))}
<form method="post" action="/admin/saas/invoices"><label>Tenant <select name="tenant_id">${tenants.map((t) => `<option value="${t.id}">${escapeHtml(t.slug)}</option>`).join("")}</select></label> <label>Subscription (optional) <select name="subscription_id"><option value="">—</option>${subscriptions.map((s) => `<option value="${s.id}">${escapeHtml(s.plan)} · ${escapeHtml(s.status)}</option>`).join("")}</select></label> <label>Amount (minor) <input name="amount_minor" type="number" min="0" value="0" required></label> <label>Currency <input name="currency" value="USD" size="4"></label> <label>Period start <input name="period_start" type="date"></label> <label>Period end <input name="period_end" type="date"></label> <button type="submit">Create invoice (draft)</button></form>
<h3>KYC review queue</h3>
${table(["Business", "Country", "Status", "Review note", ""], kycCases.map((k) => [
  escapeHtml(k.business_name), escapeHtml(k.country), escapeHtml(k.status), escapeHtml(k.review_note ?? "—"),
  `<a href="/admin/saas/kyc/${k.id}">Review</a>`,
]))}
<form method="post" action="/admin/saas/kyc"><label>Tenant (optional) <select name="tenant_id"><option value="">—</option>${tenants.map((t) => `<option value="${t.id}">${escapeHtml(t.slug)}</option>`).join("")}</select></label> <label>Business name <input name="business_name" required></label> <label>Country <input name="country" value="US" size="3" required></label> <label>Tax id ref (vault://) <input name="tax_id_ref"></label> <label>Document refs (vault://, comma-separated) <input name="document_refs"></label> <button type="submit">Open KYC case</button></form>
<p>Tax ids and documents are vault:// references only — plaintext is refused.</p>
<h3>Usage metering (last 14 days)</h3>
${table(["Date", "Stores", "Products", "Orders", "API calls"], usage.map((u) => [escapeHtml(String(u.usage_date).slice(0, 10)), String(u.stores_count), String(u.products_count), String(u.orders_count), String(u.api_calls)]))}
<form method="post" action="/admin/saas/usage/rollup" style="display:inline"><button type="submit">Run metering rollup (today)</button></form> <form method="post" action="/admin/saas/trials/expire" style="display:inline"><button type="submit">Run trial-expiry check</button></form>
<p>The trial-expiry job only ever creates a draft invoice — it never charges.</p>
<h3>Billing hooks</h3>
${table(["Event", "When", "Payload"], events.map((e) => [escapeHtml(e.event), escapeHtml(String(e.created_at).slice(0, 19)), escapeHtml(JSON.stringify(e.payload ?? {}))]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "SaaS Billing", body }) };
}

/** GET /admin/saas/subscriptions/:id */
async function saasSubscriptionPage(client, orgId, subscriptionId, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  let sub;
  try {
    sub = await getSaasSubscription(client, orgId, subscriptionId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Subscription not found", body: "<p>This subscription does not exist in your org.</p>" }) };
  }
  const invoices = await listInvoices(client, orgId, { subscriptionId: sub.id });
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/saas">← SaaS Billing</a></p>
<p>Plan: <strong>${escapeHtml(sub.plan)}</strong> · Status: <strong>${escapeHtml(sub.status)}</strong> · Price: ${formatPrice(Number(sub.price_minor), sub.currency)} · Provider: ${escapeHtml(sub.provider)}${sub.provider_ref ? ` (${escapeHtml(sub.provider_ref)})` : ""}</p>
<p>Trial ends: ${sub.trial_ends_at ? escapeHtml(String(sub.trial_ends_at).slice(0, 10)) : "no trial"} · Period: ${sub.current_period_start ? escapeHtml(String(sub.current_period_start).slice(0, 10)) : "—"} → ${sub.current_period_end ? escapeHtml(String(sub.current_period_end).slice(0, 10)) : "—"}</p>
<p>${sub.status === "trialing" || sub.status === "past_due" ? `<form method="post" action="/admin/saas/subscriptions/${sub.id}/activate" style="display:inline"><button type="submit">Activate</button></form> ` : ""}${sub.status === "active" ? `<form method="post" action="/admin/saas/subscriptions/${sub.id}/past-due" style="display:inline"><button type="submit">Mark past due</button></form> ` : ""}${sub.status !== "cancelled" ? `<form method="post" action="/admin/saas/subscriptions/${sub.id}/cancel" style="display:inline"><button type="submit">Cancel</button></form>` : ""}</p>
<h3>Invoices for this subscription</h3>
${table(["Number", "Amount", "Status"], invoices.map((i) => [`<a href="/admin/saas/invoices/${i.id}">${escapeHtml(i.number)}</a>`, formatPrice(Number(i.amount_minor), i.currency), escapeHtml(i.status)]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Subscription — ${sub.plan}`, body }) };
}

/** GET /admin/saas/invoices/:id */
async function saasInvoicePage(client, orgId, invoiceId, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  let inv;
  try {
    inv = await getInvoice(client, orgId, invoiceId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Invoice not found", body: "<p>This invoice does not exist in your org.</p>" }) };
  }
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/saas">← SaaS Billing</a></p>
<p>Invoice: <strong>${escapeHtml(inv.number)}</strong> · Amount: ${formatPrice(Number(inv.amount_minor), inv.currency)} · Status: <strong>${escapeHtml(inv.status)}</strong></p>
<p>Period: ${inv.period_start ? escapeHtml(String(inv.period_start).slice(0, 10)) : "—"} → ${inv.period_end ? escapeHtml(String(inv.period_end).slice(0, 10)) : "—"} · Due: ${inv.due_at ? escapeHtml(String(inv.due_at).slice(0, 10)) : "—"} · Paid at: ${inv.paid_at ? escapeHtml(String(inv.paid_at).slice(0, 19)) : "—"}</p>
${inv.status === "draft" ? `<form method="post" action="/admin/saas/invoices/${inv.id}/issue" style="display:inline"><button type="submit">Issue invoice</button></form>` : ""}
${inv.status === "issued" || inv.status === "overdue" ? `<h3>Record paid</h3>
<p>This records a payment the owner explicitly confirmed — it never attempts a charge. Tick the confirmation and give the test-provider reference (vault:// or test_…) from the payment record.</p>
<form method="post" action="/admin/saas/invoices/${inv.id}/record-paid"><label><input type="checkbox" name="confirm_paid" value="yes" required> I confirm this invoice was paid out of band</label> <label>Provider reference <input name="provider_ref" placeholder="test_invoice_paid" required></label> <button type="submit">Record paid</button></form>` : ""}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Invoice ${inv.number}`, body }) };
}

/** GET /admin/saas/kyc/:id */
async function saasKycPage(client, orgId, kycCaseId, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.kyc);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  let kyc;
  try {
    kyc = await getKycCase(client, orgId, kycCaseId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "KYC case not found", body: "<p>This KYC case does not exist in your org.</p>" }) };
  }
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/saas">← SaaS Billing</a></p>
<p>Business: <strong>${escapeHtml(kyc.business_name)}</strong> · Country: ${escapeHtml(kyc.country)} · Status: <strong>${escapeHtml(kyc.status)}</strong></p>
<p>Tax id ref: ${kyc.tax_id_ref ? escapeHtml(kyc.tax_id_ref) : "—"} · Documents: ${(kyc.document_refs ?? []).map((r) => escapeHtml(r)).join(", ") || "—"}</p>
<p>Reviewed by: ${kyc.reviewed_by ? escapeHtml(kyc.reviewed_by) : "—"} · Review note: ${kyc.review_note ? escapeHtml(kyc.review_note) : "—"}</p>
${kyc.status === "pending" || kyc.status === "more_info" ? `<h3>Review</h3>
<form method="post" action="/admin/saas/kyc/${kyc.id}/approve"><label>Review note <input name="review_note"></label> <button type="submit">Approve</button></form>
<form method="post" action="/admin/saas/kyc/${kyc.id}/reject"><label>Review note <input name="review_note"></label> <button type="submit">Reject</button></form>
<form method="post" action="/admin/saas/kyc/${kyc.id}/more-info"><label>Review note <input name="review_note"></label> <button type="submit">Request more info</button></form>` : "<p>This case is decided.</p>"}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `KYC — ${kyc.business_name}`, body }) };
}

async function saasCreateSubscriptionRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    const priceMinor = w64Int(form, "price_minor", { min: 0 });
    if (priceMinor === null) throw new Error("price_minor must be a non-negative integer (minor units)");
    const sub = await createSaasSubscription(client, orgId, {
      tenantId: form.get("tenant_id"),
      plan: form.get("plan"),
      trialDays: w64Int(form, "trial_days", { min: 0 }) ?? 0,
      priceMinor,
      currency: (form.get("currency") || "USD").toUpperCase(),
      providerRef: w64Text(form, "provider_ref"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_subscriptions", entityId: sub.id, action: "saas_subscription_created", details: { plan: sub.plan }, traceId });
    return { status: 303, redirect: `/admin/saas/subscriptions/${sub.id}` };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function saasSubscriptionActionRoute(client, orgId, { subscriptionId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    if (action === "activate") await activateSubscription(client, orgId, { subscriptionId });
    else if (action === "past-due") await markPastDue(client, orgId, { subscriptionId });
    else await cancelSaasSubscription(client, orgId, { subscriptionId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_subscriptions", entityId: subscriptionId, action: `saas_subscription_${action}`, details: {}, traceId });
    return { status: 303, redirect: `/admin/saas/subscriptions/${subscriptionId}` };
  } catch (err) {
    return saasSubscriptionPage(client, orgId, subscriptionId, { memberId }, err.message);
  }
}

async function saasCreateInvoiceRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    const amountMinor = w64Int(form, "amount_minor", { min: 0 });
    if (amountMinor === null) throw new Error("amount_minor must be a non-negative integer (minor units)");
    const inv = await createInvoice(client, orgId, {
      tenantId: form.get("tenant_id"),
      subscriptionId: w64Text(form, "subscription_id"),
      amountMinor,
      currency: (form.get("currency") || "USD").toUpperCase(),
      periodStart: w64Text(form, "period_start"),
      periodEnd: w64Text(form, "period_end"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_invoices", entityId: inv.id, action: "saas_invoice_created", details: { number: inv.number }, traceId });
    return { status: 303, redirect: `/admin/saas/invoices/${inv.id}` };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function saasInvoiceIssueRoute(client, orgId, { invoiceId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    await issueInvoice(client, orgId, { invoiceId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_invoices", entityId: invoiceId, action: "saas_invoice_issued", details: {}, traceId });
    return { status: 303, redirect: `/admin/saas/invoices/${invoiceId}` };
  } catch (err) {
    return saasInvoicePage(client, orgId, invoiceId, { memberId }, err.message);
  }
}

async function saasInvoicePaidRoute(client, orgId, { invoiceId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    if (form.get("confirm_paid") !== "yes") throw new Error("tick the confirmation checkbox to record this invoice as paid");
    const providerRef = w64Text(form, "provider_ref");
    if (!providerRef) throw new Error("a test-provider reference is required");
    await recordInvoicePaid(client, orgId, { invoiceId, providerRef, confirmedBy: memberId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_invoices", entityId: invoiceId, action: "saas_invoice_paid_recorded", details: { providerRef }, traceId });
    return { status: 303, redirect: `/admin/saas/invoices/${invoiceId}` };
  } catch (err) {
    return saasInvoicePage(client, orgId, invoiceId, { memberId }, err.message);
  }
}

async function saasCreateKycRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.kyc);
  if (denied) return denied;
  try {
    const kyc = await createKycCase(client, orgId, {
      tenantId: w64Text(form, "tenant_id"),
      businessName: form.get("business_name"),
      country: (form.get("country") || "").toUpperCase(),
      taxIdRef: w64Text(form, "tax_id_ref"),
      documentRefs: w64Split(form, "document_refs"),
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_kyc_cases", entityId: kyc.id, action: "saas_kyc_created", details: { businessName: kyc.business_name }, traceId });
    return { status: 303, redirect: `/admin/saas/kyc/${kyc.id}` };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function saasKycActionRoute(client, orgId, { kycCaseId, action, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.kyc);
  if (denied) return denied;
  try {
    const reviewNote = w64Text(form, "review_note");
    if (action === "approve") await approveKyc(client, orgId, { kycCaseId, reviewedBy: memberId, reviewNote });
    else if (action === "reject") await rejectKyc(client, orgId, { kycCaseId, reviewedBy: memberId, reviewNote });
    else await requestMoreInfo(client, orgId, { kycCaseId, reviewedBy: memberId, reviewNote });
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_kyc_cases", entityId: kycCaseId, action: `saas_kyc_${action}`, details: { reviewNote }, traceId });
    return { status: 303, redirect: `/admin/saas/kyc/${kycCaseId}` };
  } catch (err) {
    return saasKycPage(client, orgId, kycCaseId, { memberId }, err.message);
  }
}

async function saasTenantPlanRoute(client, orgId, { tenantId, form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasTenants);
  if (denied) return denied;
  try {
    const changed = await changeTenantPlan(client, orgId, { tenantId, plan: form.get("plan") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_tenants", entityId: tenantId, action: "saas_tenant_plan_changed", details: { plan: changed.plan }, traceId });
    return { status: 303, redirect: "/admin/saas" };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function saasTenantActionRoute(client, orgId, { tenantId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasTenants);
  if (denied) return denied;
  try {
    if (action === "suspend") await suspendTenant(client, orgId, { tenantId });
    else await cancelTenant(client, orgId, { tenantId });
    await writeAdminAudit(client, { orgId, memberId, entityType: "p2_tenants", entityId: tenantId, action: `saas_tenant_${action}ed`, details: {}, traceId });
    return { status: 303, redirect: "/admin/saas" };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function saasRollupRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    const outcome = await runUsageMeteringRollup(client, orgId, {});
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_usage_daily", entityId: orgId, action: "saas_usage_rollup_run", details: { results: outcome.results?.length ?? 0 }, traceId });
    return { status: 303, redirect: "/admin/saas" };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function saasTrialExpiryRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.saasBilling);
  if (denied) return denied;
  try {
    const outcome = await runSaasTrialExpiry(client, orgId, {});
    await writeAdminAudit(client, { orgId, memberId, entityType: "saas_subscriptions", entityId: orgId, action: "saas_trial_expiry_run", details: { activated: outcome.activated?.length ?? 0, cancelled: outcome.cancelled?.length ?? 0 }, traceId });
    return { status: 303, redirect: "/admin/saas" };
  } catch (err) {
    return saasHubPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- API keys

/** GET /admin/api-keys — keys list + issue form. The hash is never rendered; only the prefix. */
async function apiKeysPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.apiKeys);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const keys = await listApiKeys(client, orgId);
  const { rows: [limits] } = await client.query("SELECT max_api_keys, max_api_calls_day FROM p2_tenant_limits WHERE org_id = $1", [orgId]);
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/api-keys">API Keys</a> · The raw key is shown once, on the page that issues it, and never again — only its SHA-256 hash is stored, and even the hash is never rendered. Lists show the key prefix only.</p>
${limits ? `<p>Plan entitlements: <strong>${keys.filter((k) => k.status === "active").length}/${limits.max_api_keys}</strong> active keys · <strong>${limits.max_api_calls_day}</strong> calls/day cap.</p>` : "<p>This org has no tenant limits row, so no plan API cap applies.</p>"}
${table(["Name", "Prefix", "Scopes", "Per-minute limit", "Last used", "Expires", "Status", ""], keys.map((k) => [
  escapeHtml(k.name), escapeHtml(k.key_prefix), escapeHtml((k.scopes ?? []).join(", ")),
  k.max_requests_per_minute === null ? "plan default" : String(k.max_requests_per_minute),
  k.last_used_at ? escapeHtml(String(k.last_used_at).slice(0, 19)) : "never",
  k.expires_at ? escapeHtml(String(k.expires_at).slice(0, 10)) : "never",
  escapeHtml(k.status),
  `<a href="/admin/api-keys/${k.id}">Usage</a>`,
]))}
<h3>Issue a key</h3>
<form method="post" action="/admin/api-keys"><label>Name <input name="name" required></label> <label>Scopes (comma-separated, e.g. products.read, orders.read) <input name="scopes" size="40" required></label> <label>Max requests/minute (blank = plan default) <input name="max_requests_per_minute" type="number" min="1"></label> <label>Expires at (optional) <input name="expires_at" type="datetime-local"></label> <button type="submit">Issue key</button></form>`;
  return { status: 200, html: renderAdminPage({ orgName, title: "API Keys", body }) };
}

/** GET /admin/api-keys/:id — per-key usage. Never shows the raw key. */
async function apiKeyDetailPage(client, orgId, keyId, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.apiKeys);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  let key;
  try {
    key = await getApiKey(client, orgId, keyId);
  } catch {
    key = null;
  }
  if (!key) return { status: 404, html: renderAdminPage({ orgName, title: "API key not found", body: "<p>This API key does not exist in your org.</p>" }) };
  const { rows: usage } = await client.query(
    "SELECT * FROM api_key_usage_daily WHERE org_id = $1 AND api_key_id = $2 ORDER BY usage_date DESC LIMIT 30",
    [orgId, keyId],
  );
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/api-keys">← API Keys</a></p>
<p>Name: <strong>${escapeHtml(key.name)}</strong> · Prefix: ${escapeHtml(key.key_prefix)} · Status: <strong>${escapeHtml(key.status)}</strong> · Scopes: ${escapeHtml((key.scopes ?? []).join(", "))}</p>
<p>Per-minute limit: ${key.max_requests_per_minute === null ? "plan default" : String(key.max_requests_per_minute)} · Last used: ${key.last_used_at ? escapeHtml(String(key.last_used_at).slice(0, 19)) : "never"} · Expires: ${key.expires_at ? escapeHtml(String(key.expires_at).slice(0, 10)) : "never"}</p>
<p>The raw key cannot be shown again — it was displayed once at issuance. If it is lost, revoke this key and issue a new one.</p>
${key.status === "active" ? `<form method="post" action="/admin/api-keys/${key.id}/revoke" style="display:inline"><button type="submit">Revoke key</button></form>` : ""}
<h3>Daily usage</h3>
${table(["Date", "Calls"], usage.map((u) => [escapeHtml(String(u.usage_date).slice(0, 10)), String(u.calls)]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `API key — ${key.name}`, body }) };
}

async function apiKeyIssueRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.apiKeys);
  if (denied) return denied;
  try {
    const issued = await issueApiKey(client, orgId, {
      name: form.get("name"),
      scopes: w64Split(form, "scopes"),
      maxRequestsPerMinute: w64Int(form, "max_requests_per_minute", { min: 1 }),
      expiresAt: w64Text(form, "expires_at"),
      createdBy: memberId,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "api_keys", entityId: issued.id, action: "api_key_issued", details: { name: issued.name, scopes: issued.scopes }, traceId });
    const orgName = await getOrgName(client, orgId);
    // One-time display: the raw key is rendered here and nowhere
    // else. No redirect — a redirect would lose it.
    const body = `<p><strong>Copy this key now — it will never be shown again.</strong> Only its hash is stored.</p>
<p>Raw key: <code>${escapeHtml(issued.rawKey)}</code></p>
<p>Name: ${escapeHtml(issued.name)} · Prefix: ${escapeHtml(issued.key_prefix)} · Scopes: ${escapeHtml((issued.scopes ?? []).join(", "))}</p>
<p><a href="/admin/api-keys/${issued.id}">View key usage</a> · <a href="/admin/api-keys">Back to API keys</a></p>`;
    return { status: 200, html: renderAdminPage({ orgName, title: "API key issued — copy it now", body }) };
  } catch (err) {
    return apiKeysPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function apiKeyRevokeRoute(client, orgId, { keyId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.apiKeys);
  if (denied) return denied;
  try {
    await revokeApiKey(client, orgId, keyId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "api_keys", entityId: keyId, action: "api_key_revoked", details: {}, traceId });
    return { status: 303, redirect: `/admin/api-keys/${keyId}` };
  } catch (err) {
    return apiKeyDetailPage(client, orgId, keyId, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- Partners

/** GET /admin/partners — merchant signups, partner sessions, dashboards. */
async function partnersPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const { rows: signups } = await client.query(
    "SELECT id, email, business_name, slug, plan, status, verified_at, created_at FROM merchant_signups WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20",
    [orgId],
  );
  const wizard = await getWizardProgress(client, orgId);
  const sessions = await listPartnerSessions(client, orgId, {});
  const { rows: vendors } = await client.query("SELECT id, name, email, status FROM mv_vendors WHERE org_id = $1 ORDER BY name", [orgId]);
  const { rows: creators } = await client.query("SELECT id, display_name, status FROM creators WHERE org_id = $1 ORDER BY display_name", [orgId]);
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/partners">Partners</a> · Signups are passwordless: a merchant verifies by emailed token, then completes onboarding. Partner portal tokens are shown once, on the page that issues them, for the owner to deliver.</p>
<h3>Onboarding wizard (this org)</h3>
<p>Current step: <strong>${escapeHtml(wizard.currentStep)}</strong> — ${wizard.steps.map((s) => `${escapeHtml(s.key)}: ${s.done ? "done" : "pending"}`).join(" · ")}</p>
<h3>Merchant signups (linked to this org)</h3>
<p>Signups not yet linked to an org are not listed here — they appear once the signup completes and the org is provisioned.</p>
${table(["Email", "Business", "Slug", "Plan", "Status", "Verified"], signups.map((s) => [
  escapeHtml(s.email), escapeHtml(s.business_name), escapeHtml(s.slug), escapeHtml(s.plan), escapeHtml(s.status),
  s.verified_at ? escapeHtml(String(s.verified_at).slice(0, 10)) : "—",
]))}
<form method="post" action="/admin/partners/signups/expire-stale" style="display:inline"><button type="submit">Expire stale signups (pending &gt; 24h)</button></form>
<h3>Partner sessions</h3>
${table(["Kind", "Vendor / Creator", "Status", "Last used", "Expires", ""], sessions.map((s) => [
  escapeHtml(s.partner_kind),
  s.vendor_id ? `<a href="/admin/partners/vendors/${s.vendor_id}">${escapeHtml(vendors.find((v) => v.id === s.vendor_id)?.name ?? s.vendor_id)}</a>` : `<a href="/admin/partners/creators/${s.creator_id}">${escapeHtml(creators.find((c) => c.id === s.creator_id)?.display_name ?? s.creator_id)}</a>`,
  escapeHtml(s.status),
  s.last_used_at ? escapeHtml(String(s.last_used_at).slice(0, 19)) : "never",
  escapeHtml(String(s.expires_at).slice(0, 10)),
  s.status === "active" ? `<form method="post" action="/admin/partners/sessions/${s.id}/revoke" style="display:inline"><button type="submit">Revoke</button></form>` : "",
]))}
<h3>Issue a partner token</h3>
<p>The token is valid 7 days and is queued for email delivery when the partner has an address on file; it is also shown once here for the owner to deliver by hand.</p>
<form method="post" action="/admin/partners/tokens"><label>Kind <select name="partner_kind"><option value="vendor">vendor</option><option value="creator">creator</option></select></label> <label>Vendor <select name="vendor_id"><option value="">—</option>${vendors.map((v) => `<option value="${v.id}">${escapeHtml(v.name)} (${escapeHtml(v.email)})</option>`).join("")}</select></label> <label>Creator <select name="creator_id"><option value="">—</option>${creators.map((c) => `<option value="${c.id}">${escapeHtml(c.display_name)}</option>`).join("")}</select></label> <button type="submit">Issue token</button></form>
<h3>Dashboards</h3>
${table(["Vendor", "Status", ""], vendors.map((v) => [escapeHtml(v.name), escapeHtml(v.status), `<a href="/admin/partners/vendors/${v.id}">View dashboard</a>`]))}
${table(["Creator", "Status", ""], creators.map((c) => [escapeHtml(c.display_name), escapeHtml(c.status), `<a href="/admin/partners/creators/${c.id}">View dashboard</a>`]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Partners", body }) };
}

/** GET /admin/partners/vendors/:id — read-only vendor dashboard. */
async function partnerVendorPage(client, orgId, vendorId, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  let dash;
  try {
    dash = await getVendorDashboard(client, orgId, vendorId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Vendor not found", body: "<p>This vendor does not exist in your org.</p>" }) };
  }
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/partners">← Partners</a></p>
<p>Vendor: <strong>${escapeHtml(dash.vendor.name)}</strong> (${escapeHtml(dash.vendor.email)}) · Status: ${escapeHtml(dash.vendor.status)} · Commission: ${dash.vendor.commission_bps} bps</p>
<p>Offers: <strong>${dash.totals.offers}</strong> · Orders: <strong>${dash.totals.orders}</strong> · Commissions: <strong>${dash.totals.commissions}</strong> · Revenue: ${formatPrice(dash.totals.revenueMinor, "USD")} · Commission: ${dash.totals.commissionUnknown ? "unknown (a commission row has no amount yet)" : formatPrice(dash.totals.commissionMinor, "USD")}</p>
<h3>Offers</h3>
${table(["Price", "Cost", "Currency", "Status"], dash.offers.map((o) => [formatPrice(Number(o.price_minor), o.currency), formatPrice(Number(o.cost_minor), o.currency), escapeHtml(o.currency), escapeHtml(o.status)]))}
<h3>Orders</h3>
${table(["Order", "Total", "Status"], dash.orders.map((o) => [escapeHtml(o.order_number), formatPrice(Number(o.total_minor), o.currency), escapeHtml(o.status)]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Vendor — ${dash.vendor.name}`, body }) };
}

/** GET /admin/partners/creators/:id — read-only creator dashboard. */
async function partnerCreatorPage(client, orgId, creatorId, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  let dash;
  try {
    dash = await getCreatorDashboard(client, orgId, creatorId);
  } catch {
    return { status: 404, html: renderAdminPage({ orgName, title: "Creator not found", body: "<p>This creator does not exist in your org.</p>" }) };
  }
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/partners">← Partners</a></p>
<p>Creator: <strong>${escapeHtml(dash.creator.display_name)}</strong> · Status: ${escapeHtml(dash.creator.status)} · Channels: ${escapeHtml((dash.creator.channels ?? []).join(", ") || "—")}</p>
<p>Referrals: <strong>${dash.referralStats.total}</strong> (${dash.referralStats.rewarded} rewarded, ${dash.referralStats.pending} pending) · Referrer reward points: ${dash.referralStats.referrerRewardPoints}</p>
<h3>Content</h3>
${table(["Title", "Status", "Created"], dash.content.map((c) => [escapeHtml(c.title ?? c.id), escapeHtml(c.status), escapeHtml(String(c.created_at).slice(0, 10))]))}
<h3>Payout statements (read-only — no payout executes here)</h3>
${table(["Period", "Amount", "Status"], dash.payoutStatements.map((p) => [`${escapeHtml(String(p.period_start).slice(0, 10))} → ${escapeHtml(String(p.period_end).slice(0, 10))}`, formatPrice(Number(p.amount_minor), p.currency ?? "USD"), escapeHtml(p.status)]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: `Creator — ${dash.creator.display_name}`, body }) };
}

async function partnerExpireStaleRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  try {
    const outcome = await expireStaleSignups(client);
    await writeAdminAudit(client, { orgId, memberId, entityType: "merchant_signups", entityId: orgId, action: "partner_signups_expire_stale", details: { expired: outcome.expired }, traceId });
    return { status: 303, redirect: "/admin/partners" };
  } catch (err) {
    return partnersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function partnerIssueTokenRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  try {
    const kind = form.get("partner_kind");
    const issued = await issuePartnerToken(client, orgId, {
      partnerKind: kind,
      vendorId: kind === "vendor" ? w64Text(form, "vendor_id") : null,
      creatorId: kind === "creator" ? w64Text(form, "creator_id") : null,
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "partner_sessions", entityId: issued.session.id, action: "partner_token_issued", details: { partnerKind: kind, notification: issued.notification }, traceId });
    const orgName = await getOrgName(client, orgId);
    // One-time display: the token is rendered here and nowhere
    // else. No redirect — a redirect would lose it.
    const body = `<p><strong>Deliver this token now — it will never be shown again.</strong> It is valid 7 days. Delivery notice: ${escapeHtml(issued.notification)} (queued means the email is in the outbox; no_recipient means there is no address on file and this page is the only delivery).</p>
<p>Token: <code>${escapeHtml(issued.token)}</code></p>
<p><a href="/admin/partners">Back to Partners</a></p>`;
    return { status: 200, html: renderAdminPage({ orgName, title: "Partner token issued — deliver it now", body }) };
  } catch (err) {
    return partnersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function partnerRevokeSessionRoute(client, orgId, { sessionId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  try {
    await revokePartnerSession(client, orgId, sessionId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "partner_sessions", entityId: sessionId, action: "partner_session_revoked", details: {}, traceId });
    return { status: 303, redirect: "/admin/partners" };
  } catch (err) {
    return partnersPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

// ---------------------------------------------------------------- App marketplace

/** GET /admin/apps — app listings + installs. No seller payout flow: payouts are a separate owner-approved step. */
async function appsPage(client, orgId, url, { memberId = null } = {}, error = null) {
  const denied = await gateW64View(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const { rows: listings } = await client.query(
    "SELECT * FROM app_listings WHERE org_id = $1 ORDER BY created_at DESC LIMIT 20",
    [orgId],
  );
  const installed = (await listIntegrations(client, orgId)).filter((i) => i.kind === "app");
  const body = `${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<p><a href="/admin/apps">App Marketplace</a> · Listings for apps built on this platform. Installing registers the app in the integrations registry (kind 'app'). Prices are listing prices only — <strong>payouts are a separate owner-approved step</strong>; installing or publishing an app never moves money to a seller.</p>
<h3>Listings</h3>
${table(["App", "Version", "Price", "Status", "Published", ""], listings.map((l) => [
  escapeHtml(l.integration_name),
  escapeHtml(l.version),
  formatPrice(Number(l.price_minor), l.currency),
  escapeHtml(l.status),
  l.published_at ? escapeHtml(String(l.published_at).slice(0, 10)) : "—",
  `${l.status === "draft" ? `<form method="post" action="/admin/apps/${l.id}/publish" style="display:inline"><button type="submit">Publish</button></form> ` : ""}${l.status === "published" ? `<form method="post" action="/admin/apps/${l.id}/install" style="display:inline"><button type="submit">Install</button></form> <form method="post" action="/admin/apps/${l.id}/archive" style="display:inline"><button type="submit">Archive</button></form>` : ""}`,
]))}
<form method="post" action="/admin/apps"><label>Integration name <input name="integration_name" required></label> <label>Version <input name="version" value="1.0.0" required></label> <label>Description <input name="description" size="40"></label> <label>Price (minor, 0 = free) <input name="price_minor" type="number" min="0" value="0"></label> <label>Currency <input name="currency" value="USD" size="4"></label> <button type="submit">Create listing (draft)</button></form>
<h3>Installed apps</h3>
${table(["App", "Status", "Last check"], installed.map((i) => [escapeHtml(i.name), escapeHtml(i.status), i.last_check_at ? escapeHtml(String(i.last_check_at).slice(0, 19)) : "never"]))}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "App Marketplace", body }) };
}

async function appCreateRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  try {
    const priceMinor = w64Int(form, "price_minor", { min: 0 });
    if (priceMinor === null) throw new Error("price_minor must be a non-negative integer (minor units)");
    const { rows: [row] } = await client.query(
      `INSERT INTO app_listings (org_id, integration_name, version, description, price_minor, currency)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [orgId, form.get("integration_name"), form.get("version"), w64Text(form, "description"), priceMinor, (form.get("currency") || "USD").toUpperCase()],
    );
    await writeAdminAudit(client, { orgId, memberId, entityType: "app_listings", entityId: row.id, action: "app_listing_created", details: { integrationName: form.get("integration_name") }, traceId });
    return { status: 303, redirect: "/admin/apps" };
  } catch (err) {
    return appsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function appActionRoute(client, orgId, { listingId, action, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  try {
    const from = action === "publish" ? "draft" : "published";
    const to = action === "publish" ? "published" : "archived";
    const { rows: [row] } = await client.query(
      `UPDATE app_listings SET status = $1, published_at = CASE WHEN $1 = 'published' THEN now() ELSE published_at END, updated_at = now()
        WHERE id = $2 AND org_id = $3 AND status = $4 RETURNING id`,
      [to, listingId, orgId, from],
    );
    if (!row) throw new Error(`this listing cannot move from its current status to ${to}`);
    await writeAdminAudit(client, { orgId, memberId, entityType: "app_listings", entityId: listingId, action: `app_listing_${action}ed`, details: {}, traceId });
    return { status: 303, redirect: "/admin/apps" };
  } catch (err) {
    return appsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

async function appInstallRoute(client, orgId, { listingId, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, W64_PERMISSIONS.partner);
  if (denied) return denied;
  try {
    const { rows: [listing] } = await client.query(
      "SELECT integration_name FROM app_listings WHERE id = $1 AND org_id = $2",
      [listingId, orgId],
    );
    if (!listing) throw new Error("no such app listing in this org");
    const { rows: [current] } = await client.query(
      "SELECT status FROM app_listings WHERE id = $1 AND org_id = $2",
      [listingId, orgId],
    );
    if (current.status !== "published") throw new Error("only a published listing can be installed");
    // Wave 0064: install via the registry — kind 'app' was added to
    // INTEGRATION_KINDS (and the 0064 DB CHECK) for the marketplace.
    // No payout is involved; payouts stay a separate owner step.
    await registerIntegration(client, orgId, { name: listing.integration_name, kind: "app", scopes: [] });
    await writeAdminAudit(client, { orgId, memberId, entityType: "ai_integrations", entityId: listingId, action: "app_installed", details: { integrationName: listing.integration_name }, traceId });
    return { status: 303, redirect: "/admin/apps" };
  } catch (err) {
    return appsPage(client, orgId, { searchParams: new URLSearchParams() }, { memberId }, err.message);
  }
}

export async function handleAdmin(client, orgId, req, url, { form = null, upload = null, memberId = null, traceId = null, ownerToken = null } = {}) {
  // Suspension enforcement (wave 0064): a suspended/cancelled
  // tenant's admin refuses with a named 403 — except the owner's
  // data-export routes and the SaaS billing pages, which stay open
  // so the owner can read/export their data and see the path back.
  const suspensionExempt =
    url.pathname === "/admin/analytics/export" ||
    url.pathname === "/admin/exports/catalog" ||
    url.pathname === "/admin/saas" ||
    url.pathname.startsWith("/admin/saas/");
  if (!suspensionExempt) {
    try {
      await assertTenantActive(client, orgId);
    } catch (err) {
      if (err?.code === "tenant_suspended" || err?.code === "tenant_cancelled") {
        const suspended = err.code === "tenant_suspended";
        return { status: 403, html: `<h1>Account ${suspended ? "suspended" : "cancelled"}</h1><p>This merchant account is ${suspended ? "suspended" : "cancelled"}. The storefront and API are paused; your data is intact. Use <a href="/admin/analytics/export">Reports &amp; exports</a> or <a href="/admin/exports/catalog?format=xlsx">Export the catalog</a> to download your data, or visit <a href="/admin/saas">Billing</a> to review the account status.</p>` };
      }
      throw err;
    }
  }
  if (req.method === "POST") {
    // P8-02: every admin write carries a session-bound CSRF token
    // (injected into every form at render time by server.mjs). A
    // missing secret fails closed (500) so a misconfigured deploy
    // never silently runs without protection; a wrong token is 403.
    const csrfSecret = process.env.CSRF_SECRET;
    if (!csrfSecret) return { status: 500, html: "<h1>CSRF_SECRET is not set</h1>" };
    const submitted = form?.get ? form.get("csrf_token") : form?.csrf_token;
    if (!verifyCsrfToken(submitted, ownerToken, csrfSecret)) {
      return { status: 403, html: "<h1>Forbidden</h1>" };
    }
    if (url.pathname === "/admin/theme") return themePage(client, orgId, memberId, url, form, traceId);
    if (url.pathname === "/admin/posts") return createPostRoute(client, orgId, memberId, url, form, traceId);
    const postMatch = /^\/admin\/posts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(publish|unpublish|archive)$/.exec(url.pathname);
    if (postMatch) {
      const toStatus = postMatch[2] === "publish" ? "published" : postMatch[2] === "unpublish" ? "draft" : "archived";
      return transitionPostRoute(client, orgId, memberId, postMatch[1], toStatus, traceId);
    }
    const reviewMatch = /^\/admin\/reviews\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject)$/.exec(url.pathname);
    if (reviewMatch) {
      return transitionReviewRoute(client, orgId, memberId, reviewMatch[1], reviewMatch[2] === "approve" ? "approved" : "rejected", traceId);
    }
    const voidMatch = /^\/admin\/orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/invoice\/void$/.exec(url.pathname);
    if (voidMatch) return voidInvoiceRoute(client, orgId, memberId, voidMatch[1], traceId);
    if (url.pathname === "/admin/size-charts") return createSizeChartRoute(client, orgId, memberId, url, form, traceId);
    const chartMatch = /^\/admin\/size-charts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|reject)$/.exec(url.pathname);
    if (chartMatch) {
      const toStatus = chartMatch[2] === "approve" ? "approved" : chartMatch[2] === "publish" ? "published" : "rejected";
      return transitionSizeChartRoute(client, orgId, memberId, chartMatch[1], toStatus, traceId);
    }
    const assignMatch = /^\/admin\/size-charts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/assign$/.exec(url.pathname);
    if (assignMatch) return assignSizeChartRoute(client, orgId, memberId, assignMatch[1], form, traceId);
    if (url.pathname === "/admin/a-plus") return createAPlusRoute(client, orgId, memberId, url, form, traceId);
    const aPlusMatch = /^\/admin\/a-plus\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|reject)$/.exec(url.pathname);
    if (aPlusMatch) {
      const toStatus = aPlusMatch[2] === "approve" ? "approved" : aPlusMatch[2] === "publish" ? "published" : "rejected";
      return transitionAPlusRoute(client, orgId, memberId, aPlusMatch[1], toStatus, traceId);
    }
    if (url.pathname === "/admin/locales") return enableLocaleRoute(client, orgId, memberId, form, traceId);
    const defaultMatch = /^\/admin\/locales\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/default$/.exec(url.pathname);
    if (defaultMatch) return defaultLocaleRoute(client, orgId, memberId, defaultMatch[1], traceId);
    if (url.pathname === "/admin/translations") return createTranslationRoute(client, orgId, memberId, url, form, traceId);
    const translationMatch = /^\/admin\/translations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|reject)$/.exec(url.pathname);
    if (translationMatch) {
      const toStatus = translationMatch[2] === "approve" ? "approved" : translationMatch[2] === "publish" ? "published" : "rejected";
      return transitionTranslationRoute(client, orgId, memberId, translationMatch[1], toStatus, traceId);
    }
    if (url.pathname === "/admin/competitors") return createCompetitorRoute(client, orgId, memberId, url, form, traceId);
    const competitorStatusMatch = /^\/admin\/competitors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(pause|resume)$/.exec(url.pathname);
    if (competitorStatusMatch) {
      return competitorStatusRoute(client, orgId, memberId, competitorStatusMatch[1], competitorStatusMatch[2] === "pause" ? "paused" : "active", traceId);
    }
    const competitorProductMatch = /^\/admin\/competitors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/products$/.exec(url.pathname);
    if (competitorProductMatch) return addCompetitorProductRoute(client, orgId, memberId, competitorProductMatch[1], form, traceId);
    const linkMatch = /^\/admin\/competitor-products\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/link$/.exec(url.pathname);
    if (linkMatch) return linkCompetitorProductRoute(client, orgId, memberId, linkMatch[1], form, traceId);
    const priceMatch = /^\/admin\/competitors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/prices$/.exec(url.pathname);
    if (priceMatch) return recordCompetitorPriceRoute(client, orgId, memberId, priceMatch[1], form, traceId);
    const reportMatch = /^\/admin\/competitors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reports$/.exec(url.pathname);
    if (reportMatch) return draftCompetitorReportRoute(client, orgId, memberId, reportMatch[1], form, traceId);
    const reportTransitionMatch = /^\/admin\/competitor-reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|reject)$/.exec(url.pathname);
    if (reportTransitionMatch) {
      const toStatus = reportTransitionMatch[2] === "approve" ? "approved" : reportTransitionMatch[2] === "publish" ? "published" : "rejected";
      return transitionCompetitorReportRoute(client, orgId, memberId, reportTransitionMatch[1], toStatus, traceId);
    }
    if (url.pathname === "/admin/voice") return createVoiceRoute(client, orgId, memberId, url, form, traceId);
    const voiceTransitionMatch = /^\/admin\/voice\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|reject)$/.exec(url.pathname);
    if (voiceTransitionMatch) {
      const toStatus = voiceTransitionMatch[2] === "approve" ? "approved" : voiceTransitionMatch[2] === "publish" ? "published" : "rejected";
      return transitionVoiceRoute(client, orgId, memberId, voiceTransitionMatch[1], toStatus, traceId);
    }
    // --- Wave 0068 (Builder C): Voice AI admin POSTs ---
    if (url.pathname === "/admin/voice/providers") return voiceAiConnectProviderRoute(client, orgId, { form, memberId, traceId, url });
    const voiceAiTranscriptMatch = /^\/admin\/voice\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/transcript$/.exec(url.pathname);
    if (voiceAiTranscriptMatch) return voiceAiTranscriptRoute(client, orgId, memberId, voiceAiTranscriptMatch[1], { form, traceId });
    const voiceAiSuggestionMatch = /^\/admin\/voice\/suggestions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject)$/.exec(url.pathname);
    if (voiceAiSuggestionMatch) {
      return voiceAiSuggestionMatch[2] === "approve"
        ? voiceAiApproveSuggestionRoute(client, orgId, memberId, voiceAiSuggestionMatch[1], { traceId })
        : voiceAiRejectSuggestionRoute(client, orgId, memberId, voiceAiSuggestionMatch[1], { traceId });
    }
    if (url.pathname === "/admin/ads") return createCampaignRoute(client, orgId, memberId, url, form, traceId);
    const campaignStatusMatch = /^\/admin\/ads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(pause|resume)$/.exec(url.pathname);
    if (campaignStatusMatch) {
      return campaignStatusRoute(client, orgId, memberId, campaignStatusMatch[1], campaignStatusMatch[2] === "pause" ? "paused" : "active", traceId);
    }
    const metricsMatch = /^\/admin\/ads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/metrics$/.exec(url.pathname);
    if (metricsMatch) return recordMetricsRoute(client, orgId, memberId, metricsMatch[1], form, traceId);
    const generateMatch = /^\/admin\/ads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/recommendations$/.exec(url.pathname);
    if (generateMatch) return generateRecommendationsRoute(client, orgId, memberId, generateMatch[1], traceId);
    const adCopyMatch = /^\/admin\/ads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/ad-copy$/.exec(url.pathname);
    if (adCopyMatch) return draftAdCopyRoute(client, orgId, memberId, adCopyMatch[1], form, traceId);
    if (url.pathname === "/admin/ads/hub/providers") return adsHubConnectRoute(client, orgId, { form, memberId, traceId });
    const adsHubDisconnectMatch = /^\/admin\/ads\/hub\/providers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/disconnect$/.exec(url.pathname);
    if (adsHubDisconnectMatch) return adsHubDisconnectRoute(client, orgId, { configId: adsHubDisconnectMatch[1], memberId, traceId });
    const adsHubDiscoverMatch = /^\/admin\/ads\/hub\/providers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/discover-permissions$/.exec(url.pathname);
    if (adsHubDiscoverMatch) return adsHubDiscoverRoute(client, orgId, { configId: adsHubDiscoverMatch[1], memberId, traceId });
    if (url.pathname === "/admin/ads/hub/feeds") return adsHubGenerateFeedRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ads/hub/tracking") return adsHubConfigureTrackingRoute(client, orgId, { form, memberId, traceId });
    const adsHubVerifyMatch = /^\/admin\/ads\/hub\/tracking\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/verify$/.exec(url.pathname);
    if (adsHubVerifyMatch) return adsHubVerifyTrackingRoute(client, orgId, { trackingId: adsHubVerifyMatch[1], memberId, traceId });
    if (url.pathname === "/admin/ads/hub/campaigns") return adsHubCreateCampaignRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ads/hub/performance") return adsHubImportPerformanceRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ads/hub/attribution") return adsHubAttributeOrderRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ads/hub/optimizations") return adsHubRecommendRoute(client, orgId, { form, memberId, traceId });
    const adsHubOptimizationMatch = /^\/admin\/ads\/hub\/optimizations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|apply)$/.exec(url.pathname);
    if (adsHubOptimizationMatch) return adsHubOptimizationActionRoute(client, orgId, { optimizationId: adsHubOptimizationMatch[1], action: adsHubOptimizationMatch[2], memberId, traceId });
    if (url.pathname === "/admin/ads/hub/monitoring") return adsHubMonitorRoute(client, orgId, { form, memberId, traceId });
    const adsHubAlertMatch = /^\/admin\/ads\/hub\/alerts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|resolve)$/.exec(url.pathname);
    if (adsHubAlertMatch) return adsHubAlertActionRoute(client, orgId, { alertId: adsHubAlertMatch[1], action: adsHubAlertMatch[2], memberId, traceId });
    if (url.pathname === "/admin/bi/leaks/detect") return biDetectLeaksRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/leaks/thresholds") return biThresholdRoute(client, orgId, { form, memberId, traceId });
    const biLeakMatch = /^\/admin\/bi\/leaks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|resolve)$/.exec(url.pathname);
    if (biLeakMatch) return biLeakActionRoute(client, orgId, { leakId: biLeakMatch[1], action: biLeakMatch[2], memberId, traceId });
    if (url.pathname === "/admin/bi/catalog-quality/recompute") return biCatalogRecomputeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/supplier-risk/score") return biSupplierRiskScoreRoute(client, orgId, { form, memberId, traceId });
    // --- BI Wave 2 (Wave 0065): health / evaluations / lifecycle / sentiment / incubator / trends / market / pricing / portfolio ---
    if (url.pathname === "/admin/bi/health/compute") return healthComputeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/health/thresholds") return healthThresholdRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/health/thresholds/remove") return healthThresholdRemoveRoute(client, orgId, { form, memberId, traceId });
    const biHealthBreachMatch = /^\/admin\/bi\/health\/breaches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|resolve)$/.exec(url.pathname);
    if (biHealthBreachMatch) return healthBreachRoute(client, orgId, { breachId: biHealthBreachMatch[1], action: biHealthBreachMatch[2], memberId, traceId });
    if (url.pathname === "/admin/bi/evaluations/grade-demand") return gradeDemandForecastRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/evaluations/grade-creative") return gradeCreativeWinnerRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/evaluations/grade-clv") return gradeClvCohortRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/evaluations/grade-churn") return gradeChurnSignalRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/lifecycle/actions") return lifecycleActionRequestRoute(client, orgId, { form, memberId, traceId });
    const biLifecycleDecideMatch = /^\/admin\/bi\/lifecycle\/actions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject)$/.exec(url.pathname);
    if (biLifecycleDecideMatch) return lifecycleActionDecideRoute(client, orgId, { actionId: biLifecycleDecideMatch[1], decision: biLifecycleDecideMatch[2], memberId, traceId });
    const biLifecycleExecuteMatch = /^\/admin\/bi\/lifecycle\/actions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/execute$/.exec(url.pathname);
    if (biLifecycleExecuteMatch) return lifecycleActionExecuteRoute(client, orgId, { actionId: biLifecycleExecuteMatch[1], memberId, traceId });
    const biLifecycleCancelMatch = /^\/admin\/bi\/lifecycle\/actions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/.exec(url.pathname);
    if (biLifecycleCancelMatch) return lifecycleActionCancelRoute(client, orgId, { actionId: biLifecycleCancelMatch[1], memberId, traceId });
    const biRecommendationMatch = /^\/admin\/bi\/returns-prevention\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(accept|dismiss|implement)$/.exec(url.pathname);
    if (biRecommendationMatch) return recommendationDecideRoute(client, orgId, { recommendationId: biRecommendationMatch[1], decision: biRecommendationMatch[2], memberId, traceId });
    if (url.pathname === "/admin/bi/sentiment/recompute") return sentimentRecomputeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/incubator") return incubatorCreateRoute(client, orgId, { form, memberId, traceId });
    const biIncubatorValidateMatch = /^\/admin\/bi\/incubator\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/validate$/.exec(url.pathname);
    if (biIncubatorValidateMatch) return incubatorValidateRoute(client, orgId, { ideaId: biIncubatorValidateMatch[1], form, memberId, traceId });
    const biIncubatorLaunchMatch = /^\/admin\/bi\/incubator\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/launch$/.exec(url.pathname);
    if (biIncubatorLaunchMatch) return incubatorLaunchRoute(client, orgId, { ideaId: biIncubatorLaunchMatch[1], form, memberId, traceId });
    const biIncubatorGraduateMatch = /^\/admin\/bi\/incubator\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/graduate$/.exec(url.pathname);
    if (biIncubatorGraduateMatch) return incubatorGraduateRoute(client, orgId, { ideaId: biIncubatorGraduateMatch[1], form, memberId, traceId });
    const biIncubatorKillMatch = /^\/admin\/bi\/incubator\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/kill$/.exec(url.pathname);
    if (biIncubatorKillMatch) return incubatorKillRoute(client, orgId, { ideaId: biIncubatorKillMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/bi/trends/recompute") return trendsRecomputeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/market-expansion/recompute") return marketRecomputeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/bi/price-experiments") return priceExperimentCreateRoute(client, orgId, { form, memberId, traceId });
    const biPriceStartMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/start$/.exec(url.pathname);
    if (biPriceStartMatch) return priceExperimentStartRoute(client, orgId, { experimentId: biPriceStartMatch[1], memberId, traceId });
    const biPriceOutcomeMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/outcome$/.exec(url.pathname);
    if (biPriceOutcomeMatch) return priceExperimentOutcomeRoute(client, orgId, { experimentId: biPriceOutcomeMatch[1], form, memberId, traceId });
    const biPriceConcludeMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/conclude$/.exec(url.pathname);
    if (biPriceConcludeMatch) return priceExperimentConcludeRoute(client, orgId, { experimentId: biPriceConcludeMatch[1], memberId, traceId });
    const biPriceApprovalMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/request-approval$/.exec(url.pathname);
    if (biPriceApprovalMatch) return priceExperimentRequestApprovalRoute(client, orgId, { experimentId: biPriceApprovalMatch[1], memberId, traceId });
    const biPriceApplyMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/apply$/.exec(url.pathname);
    if (biPriceApplyMatch) return priceExperimentApplyRoute(client, orgId, { experimentId: biPriceApplyMatch[1], form, memberId, traceId });
    const biPriceCancelMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/.exec(url.pathname);
    if (biPriceCancelMatch) return priceExperimentCancelRoute(client, orgId, { experimentId: biPriceCancelMatch[1], memberId, traceId });
    const biPriceDiscardMatch = /^\/admin\/bi\/price-experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/discard$/.exec(url.pathname);
    if (biPriceDiscardMatch) return priceExperimentDiscardRoute(client, orgId, { experimentId: biPriceDiscardMatch[1], memberId, traceId });
    if (url.pathname === "/admin/bi/portfolio") return portfolioCreateRoute(client, orgId, { form, memberId, traceId });
    const biPortfolioAllocationMatch = /^\/admin\/bi\/portfolio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/allocations$/.exec(url.pathname);
    if (biPortfolioAllocationMatch) return portfolioAllocationRoute(client, orgId, { budgetId: biPortfolioAllocationMatch[1], form, memberId, traceId });
    const biPortfolioSubmitMatch = /^\/admin\/bi\/portfolio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/submit$/.exec(url.pathname);
    if (biPortfolioSubmitMatch) return portfolioSubmitRoute(client, orgId, { budgetId: biPortfolioSubmitMatch[1], memberId, traceId });
    const biPortfolioDecideMatch = /^\/admin\/bi\/portfolio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/decide$/.exec(url.pathname);
    if (biPortfolioDecideMatch) return portfolioDecideRoute(client, orgId, { budgetId: biPortfolioDecideMatch[1], form, memberId, traceId });
    const biPortfolioExecuteMatch = /^\/admin\/bi\/portfolio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/execute$/.exec(url.pathname);
    if (biPortfolioExecuteMatch) return portfolioExecuteRoute(client, orgId, { budgetId: biPortfolioExecuteMatch[1], memberId, traceId });
    const biPortfolioCompleteMatch = /^\/admin\/bi\/portfolio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/complete$/.exec(url.pathname);
    if (biPortfolioCompleteMatch) return portfolioCompleteRoute(client, orgId, { budgetId: biPortfolioCompleteMatch[1], memberId, traceId });
    const biPortfolioCancelMatch = /^\/admin\/bi\/portfolio\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/.exec(url.pathname);
    if (biPortfolioCancelMatch) return portfolioCancelRoute(client, orgId, { budgetId: biPortfolioCancelMatch[1], memberId, traceId });
    // --- Wave 0066: reliability (SLOs / alerting / DR / DLQ / CDN / rate limits / MFA / privacy / a11y) ---
    if (url.pathname === "/admin/reliability/slos") return sloCreateRoute(client, orgId, { form, memberId, traceId });
    const relSloBreachMatch = /^\/admin\/reliability\/slos\/breaches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|resolve)$/.exec(url.pathname);
    if (relSloBreachMatch) return sloBreachRoute(client, orgId, { breachId: relSloBreachMatch[1], action: relSloBreachMatch[2], memberId, traceId });
    if (url.pathname === "/admin/reliability/alert-routes") return alertRouteSaveRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/dr/run") {
      // The drill needs a CREATEDB connection (DRILL_DATABASE_URL);
      // without it the route records a fail-closed drill, never a pass.
      const owner = drillOwnerPool();
      try {
        return await drRunRoute(client, orgId, { form, memberId, traceId, owner });
      } finally {
        await endDrillOwnerPool(owner);
      }
    }
    const relDlqRedriveMatch = /^\/admin\/reliability\/dlq\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/redrive$/.exec(url.pathname);
    if (relDlqRedriveMatch) return dlqRedriveRoute(client, orgId, { form, dlqId: relDlqRedriveMatch[1], memberId, traceId });
    const relDlqDiscardMatch = /^\/admin\/reliability\/dlq\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/discard$/.exec(url.pathname);
    if (relDlqDiscardMatch) return dlqDiscardRoute(client, orgId, { form, dlqId: relDlqDiscardMatch[1], memberId, traceId });
    if (url.pathname === "/admin/reliability/cdn/save") return cdnSaveRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/cdn/invalidate") return cdnInvalidateRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/rate-limits/lift") return rateLimitLiftRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/mfa/enroll") return mfaEnrollRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/mfa/confirm") return mfaConfirmRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/mfa/disable") return mfaDisableRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/reliability/mfa/required") return mfaRequiredRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/mfa/verify") return mfaVerifyRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/dsar/create") return dsarCreateRoute(client, orgId, { form, memberId, traceId });
    const relDsarMatch = /^\/admin\/reliability\/dsar\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(start|fulfill|reject|erase)$/.exec(url.pathname);
    if (relDsarMatch) {
      const dsarId = relDsarMatch[1];
      if (relDsarMatch[2] === "start") return dsarStartRoute(client, orgId, { dsarId, memberId, traceId });
      if (relDsarMatch[2] === "fulfill") return dsarFulfillRoute(client, orgId, { dsarId, memberId, traceId });
      if (relDsarMatch[2] === "reject") return dsarRejectRoute(client, orgId, { form, dsarId, memberId, traceId });
      return dsarEraseRoute(client, orgId, { dsarId, memberId, traceId });
    }
    if (url.pathname === "/admin/reliability/cmp/save") return cmpSaveRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/retention/policy") return retentionPolicyRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/reliability/retention/dry-run") return retentionDryRunRoute(client, orgId, { memberId, traceId });
    const relRetentionMatch = /^\/admin\/reliability\/retention\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(execute|cancel)$/.exec(url.pathname);
    if (relRetentionMatch) {
      if (relRetentionMatch[2] === "execute") return retentionExecuteRoute(client, orgId, { runId: relRetentionMatch[1], memberId, traceId });
      return retentionCancelRoute(client, orgId, { runId: relRetentionMatch[1], memberId, traceId });
    }
    const relA11yMatch = /^\/admin\/reliability\/a11y\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|fix|wont_fix)$/.exec(url.pathname);
    if (relA11yMatch) return a11yDecideRoute(client, orgId, { findingId: relA11yMatch[1], action: relA11yMatch[2], memberId, traceId });
    // --- CX reliability (Wave 0062): returns / disputes / fraud / promises / duty / dunning ---
    const cxReturnMatch = /^\/admin\/cx\/returns\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|receive|complete|cancel)$/.exec(url.pathname);
    if (cxReturnMatch) return returnActionRoute(client, orgId, { returnId: cxReturnMatch[1], action: cxReturnMatch[2], memberId, traceId });
    if (url.pathname === "/admin/cx/returns/reasons") return addReturnReasonRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/cx/returns/reasons/toggle") return toggleReturnReasonRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/cx/disputes/open") return disputeCreateRoute(client, orgId, { form, memberId, traceId });
    const cxDisputeEvidenceMatch = /^\/admin\/cx\/disputes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/evidence$/.exec(url.pathname);
    if (cxDisputeEvidenceMatch) return disputeEvidenceRoute(client, orgId, { disputeId: cxDisputeEvidenceMatch[1], form, memberId, traceId });
    const cxDisputeProposeMatch = /^\/admin\/cx\/disputes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/propose$/.exec(url.pathname);
    if (cxDisputeProposeMatch) return disputeProposeRoute(client, orgId, { disputeId: cxDisputeProposeMatch[1], form, memberId, traceId });
    const cxDisputeResolveMatch = /^\/admin\/cx\/disputes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/.exec(url.pathname);
    if (cxDisputeResolveMatch) return disputeResolveRoute(client, orgId, { disputeId: cxDisputeResolveMatch[1], form, memberId, traceId });
    const cxDisputeCloseMatch = /^\/admin\/cx\/disputes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/close$/.exec(url.pathname);
    if (cxDisputeCloseMatch) return disputeTransitionRoute(client, orgId, { disputeId: cxDisputeCloseMatch[1], toStatus: "closed", memberId, traceId });
    if (url.pathname === "/admin/cx/fraud/score") return fraudScoreRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/cx/fraud/rules") return fraudRuleRoute(client, orgId, { form, memberId, traceId });
    const cxFraudMatch = /^\/admin\/cx\/fraud\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(reviewing|clear|confirm-fraud)$/.exec(url.pathname);
    if (cxFraudMatch) {
      const toStatus = cxFraudMatch[2] === "reviewing" ? "reviewing" : cxFraudMatch[2] === "clear" ? "cleared" : "confirmed_fraud";
      return fraudReviewTransitionRoute(client, orgId, { reviewId: cxFraudMatch[1], toStatus, memberId, traceId });
    }
    const cxPromiseDeliverMatch = /^\/admin\/cx\/promises\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/deliver$/.exec(url.pathname);
    if (cxPromiseDeliverMatch) return recordDeliveryRoute(client, orgId, { promiseId: cxPromiseDeliverMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/cx/accuracy/recompute") return accuracyRecomputeRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/cx/duty") return dutySaveRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/cx/duty/backfill") return dutyBackfillRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/cx/dunning/schedule") return dunningScheduleRoute(client, orgId, { form, memberId, traceId });
    const cxDunningReviewMatch = /^\/admin\/cx\/dunning\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/review$/.exec(url.pathname);
    if (cxDunningReviewMatch) return dunningReviewRoute(client, orgId, { attemptId: cxDunningReviewMatch[1], memberId, traceId });
    // --- CX experience (Wave 0063): loyalty / visual search / retention / sizing / creators / protocols ---
    if (url.pathname === "/admin/cx/loyalty") return loyaltySaveRoute(client, orgId, { form, memberId, traceId });
    const cxLoyaltyStatusMatch = /^\/admin\/cx\/loyalty\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|pause|archive)$/.exec(url.pathname);
    if (cxLoyaltyStatusMatch) return loyaltyStatusRoute(client, orgId, { storeId: cxLoyaltyStatusMatch[1], action: cxLoyaltyStatusMatch[2], memberId, traceId });
    const cxGiftCardMatch = /^\/admin\/cx\/loyalty\/gift-cards\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(expire|void)$/.exec(url.pathname);
    if (cxGiftCardMatch) return giftCardStatusRoute(client, orgId, { giftCardId: cxGiftCardMatch[1], action: cxGiftCardMatch[2], memberId, traceId });
    if (url.pathname === "/admin/cx/loyalty/referrals") return referralCreateRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/cx/retention/toggle") return retentionToggleRoute(client, orgId, { form, memberId, traceId });
    const cxExchangeApproveMatch = /^\/admin\/cx\/size-exchanges\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/approve$/.exec(url.pathname);
    if (cxExchangeApproveMatch) return sizeExchangeApproveRoute(client, orgId, { exchangeId: cxExchangeApproveMatch[1], form, memberId, traceId });
    const cxExchangeFulfilMatch = /^\/admin\/cx\/size-exchanges\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fulfil$/.exec(url.pathname);
    if (cxExchangeFulfilMatch) return sizeExchangeFulfilRoute(client, orgId, { exchangeId: cxExchangeFulfilMatch[1], memberId, traceId });
    const cxExchangeCancelMatch = /^\/admin\/cx\/size-exchanges\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/.exec(url.pathname);
    if (cxExchangeCancelMatch) return sizeExchangeCancelRoute(client, orgId, { exchangeId: cxExchangeCancelMatch[1], memberId, traceId });
    if (url.pathname === "/admin/cx/creators") return creatorCreateRoute(client, orgId, { form, memberId, traceId });
    const cxCreatorStatusMatch = /^\/admin\/cx\/creators\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(pause|activate)$/.exec(url.pathname);
    if (cxCreatorStatusMatch) return creatorStatusRoute(client, orgId, { creatorId: cxCreatorStatusMatch[1], action: cxCreatorStatusMatch[2], memberId, traceId });
    const cxContentApproveMatch = /^\/admin\/cx\/creator-content\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/approve$/.exec(url.pathname);
    if (cxContentApproveMatch) return creatorContentApproveRoute(client, orgId, { contentId: cxContentApproveMatch[1], form, memberId, traceId });
    const cxContentRejectMatch = /^\/admin\/cx\/creator-content\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reject$/.exec(url.pathname);
    if (cxContentRejectMatch) return creatorContentRejectRoute(client, orgId, { contentId: cxContentRejectMatch[1], memberId, traceId });
    const cxPayoutGenerateMatch = /^\/admin\/cx\/creators\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/payouts$/.exec(url.pathname);
    if (cxPayoutGenerateMatch) return payoutGenerateRoute(client, orgId, { creatorId: cxPayoutGenerateMatch[1], form, memberId, traceId });
    const cxPayoutIssueMatch = /^\/admin\/cx\/payouts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/issue$/.exec(url.pathname);
    if (cxPayoutIssueMatch) return payoutIssueRoute(client, orgId, { statementId: cxPayoutIssueMatch[1], memberId, traceId });
    const cxPayoutPaidMatch = /^\/admin\/cx\/payouts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/mark-paid$/.exec(url.pathname);
    if (cxPayoutPaidMatch) return payoutPaidRoute(client, orgId, { statementId: cxPayoutPaidMatch[1], memberId, traceId });
    const cxProtocolMatch = /^\/admin\/cx\/protocols\/(ap2|a2a|mcp)\/(enable|disable)$/.exec(url.pathname);
    if (cxProtocolMatch) return protocolToggleRoute(client, orgId, { protocol: cxProtocolMatch[1], action: cxProtocolMatch[2], form, memberId, traceId });
    // --- Wave 0064: PIM / Merchandising / SaaS / API keys / Partners / Apps ---
    if (url.pathname === "/admin/pim/taxonomy") return pimCreateTaxonomyRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/pim/attribute-sets") return pimCreateSetRoute(client, orgId, { form, memberId, traceId });
    const pimSetMatch = /^\/admin\/pim\/attribute-sets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/transition$/.exec(url.pathname);
    if (pimSetMatch) return pimSetTransitionRoute(client, orgId, { setId: pimSetMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/pim/attributes") return pimCreateAttributeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/pim/values") return pimSetValueRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/pim/enrichments") return pimDraftEnrichmentRoute(client, orgId, { form, memberId, traceId });
    const pimEnrichMatch = /^\/admin\/pim\/enrichments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|apply)$/.exec(url.pathname);
    if (pimEnrichMatch) return pimEnrichmentActionRoute(client, orgId, { enrichmentId: pimEnrichMatch[1], action: pimEnrichMatch[2], memberId, traceId });
    if (url.pathname === "/admin/pim/bulk-edits") return pimCreateBulkEditRoute(client, orgId, { form, memberId, traceId });
    const pimBulkMatch = /^\/admin\/pim\/bulk-edits\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(apply|cancel)$/.exec(url.pathname);
    if (pimBulkMatch) return pimBulkEditActionRoute(client, orgId, { bulkEditId: pimBulkMatch[1], action: pimBulkMatch[2], memberId, traceId });
    if (url.pathname === "/admin/pim/channel-mappings") return pimChannelMappingRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/merchandising/rules") return merchCreateRuleRoute(client, orgId, { form, memberId, traceId });
    const merchRuleMatch = /^\/admin\/merchandising\/rules\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|pause|archive)$/.exec(url.pathname);
    if (merchRuleMatch) return merchRuleActionRoute(client, orgId, { ruleId: merchRuleMatch[1], action: merchRuleMatch[2], memberId, traceId });
    if (url.pathname === "/admin/merchandising/featured") return merchFeaturedRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/merchandising/featured/unset") return merchFeaturedUnsetRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/merchandising/positions") return merchPositionRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/merchandising/experiments") return merchExperimentRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/saas/subscriptions") return saasCreateSubscriptionRoute(client, orgId, { form, memberId, traceId });
    const saasSubMatch = /^\/admin\/saas\/subscriptions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|past-due|cancel)$/.exec(url.pathname);
    if (saasSubMatch) return saasSubscriptionActionRoute(client, orgId, { subscriptionId: saasSubMatch[1], action: saasSubMatch[2], memberId, traceId });
    if (url.pathname === "/admin/saas/invoices") return saasCreateInvoiceRoute(client, orgId, { form, memberId, traceId });
    const saasInvIssueMatch = /^\/admin\/saas\/invoices\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/issue$/.exec(url.pathname);
    if (saasInvIssueMatch) return saasInvoiceIssueRoute(client, orgId, { invoiceId: saasInvIssueMatch[1], memberId, traceId });
    const saasInvPaidMatch = /^\/admin\/saas\/invoices\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/record-paid$/.exec(url.pathname);
    if (saasInvPaidMatch) return saasInvoicePaidRoute(client, orgId, { invoiceId: saasInvPaidMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/saas/kyc") return saasCreateKycRoute(client, orgId, { form, memberId, traceId });
    const saasKycMatch = /^\/admin\/saas\/kyc\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|more-info)$/.exec(url.pathname);
    if (saasKycMatch) return saasKycActionRoute(client, orgId, { kycCaseId: saasKycMatch[1], action: saasKycMatch[2], form, memberId, traceId });
    const saasTenantPlanMatch = /^\/admin\/saas\/tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/plan$/.exec(url.pathname);
    if (saasTenantPlanMatch) return saasTenantPlanRoute(client, orgId, { tenantId: saasTenantPlanMatch[1], form, memberId, traceId });
    const saasTenantActionMatch = /^\/admin\/saas\/tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(suspend|cancel)$/.exec(url.pathname);
    if (saasTenantActionMatch) return saasTenantActionRoute(client, orgId, { tenantId: saasTenantActionMatch[1], action: saasTenantActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/saas/usage/rollup") return saasRollupRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/saas/trials/expire") return saasTrialExpiryRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/api-keys") return apiKeyIssueRoute(client, orgId, { form, memberId, traceId });
    const apiKeyRevokeMatch = /^\/admin\/api-keys\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/.exec(url.pathname);
    if (apiKeyRevokeMatch) return apiKeyRevokeRoute(client, orgId, { keyId: apiKeyRevokeMatch[1], memberId, traceId });
    if (url.pathname === "/admin/partners/signups/expire-stale") return partnerExpireStaleRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/partners/tokens") return partnerIssueTokenRoute(client, orgId, { form, memberId, traceId });
    const partnerSessionMatch = /^\/admin\/partners\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/.exec(url.pathname);
    if (partnerSessionMatch) return partnerRevokeSessionRoute(client, orgId, { sessionId: partnerSessionMatch[1], memberId, traceId });
    if (url.pathname === "/admin/apps") return appCreateRoute(client, orgId, { form, memberId, traceId });
    const appActionMatch = /^\/admin\/apps\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(publish|archive)$/.exec(url.pathname);
    if (appActionMatch) return appActionRoute(client, orgId, { listingId: appActionMatch[1], action: appActionMatch[2], memberId, traceId });
    const appInstallMatch = /^\/admin\/apps\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/install$/.exec(url.pathname);
    if (appInstallMatch) return appInstallRoute(client, orgId, { listingId: appInstallMatch[1], memberId, traceId });
    if (url.pathname === "/admin/scheduler/run") return schedulerRunRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/scheduler/jobs") return schedulerJobToggleRoute(client, orgId, { form, memberId, traceId });
    // --- Wave 0069: AI Brain (CSRF is checked above; RBAC ai.brain.manage inside each route) ---
    if (url.pathname === "/admin/ai-brain/providers") return aiBrainSaveProviderRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai-brain/probe") return aiBrainProbeRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai-brain/run") return aiBrainRunRoute(client, orgId, { form, memberId, traceId });
    // Wave 0071: owner single-chat UI (CSRF already checked above).
    if (url.pathname === "/admin/chat/new") return chatNewRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/chat/send") return chatSendRoute(client, orgId, { form, memberId, traceId });
    const chatDecideMatch = /^\/admin\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject)$/.exec(url.pathname);
    if (chatDecideMatch) {
      return chatDecideMatch[2] === "approve"
        ? chatApproveRoute(client, orgId, chatDecideMatch[1], { form, memberId, traceId })
        : chatRejectRoute(client, orgId, chatDecideMatch[1], { form, memberId, traceId });
    }
    if (url.pathname === "/admin/notifications/providers") return notificationProviderConnectRoute(client, orgId, { form, memberId, traceId });
    // --- Wave 0072 (Builder C): WhatsApp admin (CSRF checked above; RBAC inside each route) ---
    if (url.pathname === "/admin/whatsapp/providers") return whatsappProviderConnectRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/whatsapp/optins") return whatsappOptInRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/whatsapp/optout") return whatsappOptOutRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/whatsapp/funnels") return whatsappFunnelCreateRoute(client, orgId, { form, memberId, traceId });
    const whatsappFunnelToggleMatch = /^\/admin\/whatsapp\/funnels\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/toggle$/.exec(url.pathname);
    if (whatsappFunnelToggleMatch) return whatsappFunnelToggleRoute(client, orgId, { funnelId: whatsappFunnelToggleMatch[1], memberId, traceId });
    if (url.pathname === "/admin/whatsapp/campaigns") return whatsappCampaignCreateRoute(client, orgId, { form, memberId, traceId });
    const whatsappCampaignRunMatch = /^\/admin\/whatsapp\/campaigns\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/run$/.exec(url.pathname);
    if (whatsappCampaignRunMatch) return whatsappCampaignRunRoute(client, orgId, { campaignId: whatsappCampaignRunMatch[1], memberId, traceId });
    if (url.pathname === "/admin/whatsapp/test-send") return whatsappTestSendRoute(client, orgId, { form, memberId, traceId });
    // --- Wave 0074 (Builder B): Shipments + NDR admin (CSRF checked above; RBAC inside each route) ---
    const shipmentTrackingMatch = /^\/admin\/shipments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/tracking$/.exec(url.pathname);
    if (shipmentTrackingMatch) return shipmentTrackingRoute(client, orgId, { fulfillmentId: shipmentTrackingMatch[1], form, memberId, traceId });
    const shipmentEventMatch = /^\/admin\/shipments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/events$/.exec(url.pathname);
    if (shipmentEventMatch) return shipmentEventRoute(client, orgId, { fulfillmentId: shipmentEventMatch[1], form, memberId, traceId });
    const ndrContactMatch = /^\/admin\/shipments\/ndr\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/contact$/.exec(url.pathname);
    if (ndrContactMatch) return ndrContactRoute(client, orgId, { caseId: ndrContactMatch[1], memberId, traceId });
    const ndrResolveMatch = /^\/admin\/shipments\/ndr\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/.exec(url.pathname);
    if (ndrResolveMatch) return ndrResolveRoute(client, orgId, { caseId: ndrResolveMatch[1], form, memberId, traceId });
    // --- Wave 0075 (Builder C): Telegram admin (CSRF checked above; RBAC inside each route) ---
    if (url.pathname === "/admin/telegram/bot") return telegramBotRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/telegram/chats/bind") return telegramChatBindRoute(client, orgId, { form, memberId, traceId });
    const telegramChatRevokeMatch = /^\/admin\/telegram\/chats\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/.exec(url.pathname);
    if (telegramChatRevokeMatch) return telegramChatRevokeRoute(client, orgId, { chatId: telegramChatRevokeMatch[1], memberId, traceId });
    if (url.pathname === "/admin/telegram/channels") return telegramChannelAddRoute(client, orgId, { form, memberId, traceId });
    const telegramChannelActivateMatch = /^\/admin\/telegram\/channels\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/activate$/.exec(url.pathname);
    if (telegramChannelActivateMatch) return telegramChannelActivateRoute(client, orgId, { channelId: telegramChannelActivateMatch[1], memberId, traceId });
    const telegramChannelDeactivateMatch = /^\/admin\/telegram\/channels\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/deactivate$/.exec(url.pathname);
    if (telegramChannelDeactivateMatch) return telegramChannelDeactivateRoute(client, orgId, { channelId: telegramChannelDeactivateMatch[1], memberId, traceId });
    const telegramMentionImportMatch = /^\/admin\/telegram\/mentions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/import-draft$/.exec(url.pathname);
    if (telegramMentionImportMatch) return telegramMentionImportDraftRoute(client, orgId, { mentionId: telegramMentionImportMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/roles") return createRoleRoute(client, orgId, { form, memberId, traceId });
    const roleGrantMatch = /^\/admin\/roles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/permissions$/.exec(url.pathname);
    if (roleGrantMatch) return grantPermissionRoute(client, orgId, { roleId: roleGrantMatch[1], form, memberId, traceId });
    const roleRevokeMatch = /^\/admin\/roles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/permissions\/([a-z]+(?:\.[a-z]+)+)\/revoke$/.exec(url.pathname);
    if (roleRevokeMatch) return revokePermissionRoute(client, orgId, { roleId: roleRevokeMatch[1], permission: roleRevokeMatch[2], memberId, traceId });
    const roleAssignMatch = /^\/admin\/roles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/assign$/.exec(url.pathname);
    if (roleAssignMatch) return assignRoleRoute(client, orgId, { roleId: roleAssignMatch[1], form, memberId, traceId });
    const roleUnassignMatch = /^\/admin\/roles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/unassign\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
    if (roleUnassignMatch) return unassignRoleRoute(client, orgId, { roleId: roleUnassignMatch[1], assigneeId: roleUnassignMatch[2], memberId, traceId });
    const recommendationMatch = /^\/admin\/ad-recommendations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|apply|reject)$/.exec(url.pathname);
    if (recommendationMatch) {
      const toStatus = recommendationMatch[2] === "approve" ? "approved" : recommendationMatch[2] === "apply" ? "applied" : "rejected";
      return transitionRecommendationRoute(client, orgId, memberId, recommendationMatch[1], toStatus, traceId);
    }
    if (url.pathname === "/admin/payments/recover") return recoverPaymentRoute(client, orgId, memberId, form, traceId);
    if (url.pathname === "/admin/refunds/issue") return issueRefundRoute(client, orgId, memberId, form, traceId);
    if (url.pathname === "/admin/settlements/generate") return generateSettlementRoute(client, orgId, memberId, form, traceId);
    if (url.pathname === "/admin/suppliers/register") return registerSupplierRoute(client, orgId, memberId, form, traceId);
    const supplierCapabilitiesMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/capabilities$/.exec(url.pathname);
    if (supplierCapabilitiesMatch) return walkCapabilityRoute(client, orgId, memberId, supplierCapabilitiesMatch[1], form, traceId);
    const supplierVerifyMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/verify-test$/.exec(url.pathname);
    if (supplierVerifyMatch) return verifyTestRoute(client, orgId, memberId, supplierVerifyMatch[1], traceId);
    // --- Wave 0073 (Builder B): No-API supplier fallback kit (CSRF checked above; RBAC inside each route) ---
    const fallbackCsvMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/csv$/.exec(url.pathname);
    if (fallbackCsvMatch) return fallbackCsvRoute(client, orgId, fallbackCsvMatch[1], { form, memberId, traceId });
    const fallbackFeedMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/feed$/.exec(url.pathname);
    if (fallbackFeedMatch) return fallbackFeedRoute(client, orgId, fallbackFeedMatch[1], { form, memberId, traceId });
    const fallbackWebhookMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/webhook$/.exec(url.pathname);
    if (fallbackWebhookMatch) return fallbackWebhookRoute(client, orgId, fallbackWebhookMatch[1], { form, memberId, traceId });
    const fallbackBrowserCreateMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/browser-tasks$/.exec(url.pathname);
    if (fallbackBrowserCreateMatch) return fallbackBrowserTaskCreateRoute(client, orgId, fallbackBrowserCreateMatch[1], { form, memberId, traceId });
    const fallbackBrowserActionMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/browser-tasks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|executed|confirm|fail)$/.exec(url.pathname);
    if (fallbackBrowserActionMatch) return fallbackBrowserTaskActionRoute(client, orgId, fallbackBrowserActionMatch[1], fallbackBrowserActionMatch[2], fallbackBrowserActionMatch[3], { form, memberId, traceId });
    const fallbackInternalMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/internal-endpoints$/.exec(url.pathname);
    if (fallbackInternalMatch) return fallbackInternalEndpointRoute(client, orgId, fallbackInternalMatch[1], { form, memberId, traceId });
    const fallbackApiDraftMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/api-requests\/draft$/.exec(url.pathname);
    if (fallbackApiDraftMatch) return fallbackApiRequestDraftRoute(client, orgId, fallbackApiDraftMatch[1], { form, memberId, traceId });
    const fallbackApiSendMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/api-requests\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/send$/.exec(url.pathname);
    if (fallbackApiSendMatch) return fallbackApiRequestSendRoute(client, orgId, fallbackApiSendMatch[1], fallbackApiSendMatch[2], { memberId, traceId });
    const fallbackApiResolveMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/api-requests\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/.exec(url.pathname);
    if (fallbackApiResolveMatch) return fallbackApiRequestResolveRoute(client, orgId, fallbackApiResolveMatch[1], fallbackApiResolveMatch[2], { form, memberId, traceId });
    if (url.pathname === "/admin/ai/opportunities/scan") return aiRadarRunRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/risk/run") return aiRiskRunRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/memory") return aiMemoryCreateRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai/experiments") return aiExperimentCreateRoute(client, orgId, { form, memberId, traceId });
    const aiExperimentActionMatch = /^\/admin\/ai\/experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(start|cancel|conclude|outcome)$/.exec(url.pathname);
    if (aiExperimentActionMatch) return aiExperimentActionRoute(client, orgId, { form, memberId, traceId, experimentId: aiExperimentActionMatch[1], action: aiExperimentActionMatch[2] });
    if (url.pathname === "/admin/ai/launches") return aiLaunchCreateRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai/simulations") return aiSimulationRunRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai/evaluations/record-actual") return aiEvaluationRecordActualRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai/evaluations/evaluate") return aiEvaluationEvaluateRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/evaluations/expire") return aiEvaluationExpireRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/incidents/run") return aiIncidentsRunRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/truth/reconcile") return aiTruthReconcileRoute(client, orgId, { form, memberId, traceId });
    const incidentRecoverMatch = url.pathname.match(/^\/admin\/ai\/incidents\/([0-9a-f-]{36})\/recover$/);
    if (incidentRecoverMatch) return aiIncidentRecoverRoute(client, orgId, { form, memberId, traceId });
    const incidentIgnoreMatch = url.pathname.match(/^\/admin\/ai\/incidents\/([0-9a-f-]{36})\/ignore$/);
    if (incidentIgnoreMatch) return aiIncidentIgnoreRoute(client, orgId, { form, memberId, traceId });
    const aiLaunchActionMatch = /^\/admin\/ai\/launches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(start|pause|cancel|run)$/.exec(url.pathname);
    if (aiLaunchActionMatch) return aiLaunchActionRoute(client, orgId, { memberId, traceId, flowId: aiLaunchActionMatch[1], action: aiLaunchActionMatch[2] });
    if (url.pathname === "/admin/ai/budget/check") return aiBudgetBurnRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/cashflow/snapshot") return aiCashFlowRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/ai/workflows") return aiWorkflowCreateRoute(client, orgId, { form, memberId, traceId });
    const aiWorkflowActionMatch = /^\/admin\/ai\/workflows\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|pause|retire|run)$/.exec(url.pathname);
    if (aiWorkflowActionMatch) return aiWorkflowActionRoute(client, orgId, { memberId, traceId, workflowId: aiWorkflowActionMatch[1], action: aiWorkflowActionMatch[2] });
    if (url.pathname === "/admin/ai/integrations/seed") return aiRegistrySeedRoute(client, orgId, { memberId, traceId });
    const aiIntegrationCheckMatch = /^\/admin\/ai\/integrations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/check$/.exec(url.pathname);
    if (aiIntegrationCheckMatch) return aiIntegrationCheckRoute(client, orgId, { memberId, traceId, integrationId: aiIntegrationCheckMatch[1] });
    if (url.pathname === "/admin/ai/events") return aiEventPublishRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/ai/events/route") return aiRouteEventsRoute(client, orgId, { memberId, traceId });
    const aiDecisionOutcomeMatch = /^\/admin\/ai\/decisions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/outcome$/.exec(url.pathname);
    if (aiDecisionOutcomeMatch) return aiDecisionOutcomeRoute(client, orgId, { form, memberId, traceId, decisionId: aiDecisionOutcomeMatch[1] });
    if (url.pathname === "/admin/ai/policies") {
      const split = (v) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      try {
        await setPolicy(client, orgId, {
          authorityMode: form.get("authority_mode"),
          marginFloorBps: Number(form.get("margin_floor_bps")),
          dailyAdBudgetMinor: Number(form.get("daily_ad_budget_minor")),
          priceMinBps: Number(form.get("price_min_bps")),
          priceMaxBps: Number(form.get("price_max_bps")),
          approvedSuppliers: split(form.get("approved_suppliers")),
          allowedRegions: split(form.get("allowed_regions")),
        });
      } catch (err) {
        return aiPoliciesPage(client, orgId, url, err.message);
      }
      return { status: 303, redirect: "/admin/ai/policies?saved=1" };
    }
    const aiPlanApproveMatch = /^\/admin\/ai\/plans\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/approve$/.exec(url.pathname);
    if (aiPlanApproveMatch) {
      try {
        await transitionPlan(client, orgId, aiPlanApproveMatch[1], "approved");
      } catch (err) {
        return aiPlanPage(client, orgId, aiPlanApproveMatch[1], err.message);
      }
      return { status: 303, redirect: `/admin/ai/plans/${aiPlanApproveMatch[1]}` };
    }
    const aiPlanRunMatch = /^\/admin\/ai\/plans\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/run$/.exec(url.pathname);
    if (aiPlanRunMatch) {
      try {
        await executePlan(client, orgId, { planId: aiPlanRunMatch[1] });
      } catch (err) {
        return aiPlanPage(client, orgId, aiPlanRunMatch[1], err.message);
      }
      return { status: 303, redirect: `/admin/ai/plans/${aiPlanRunMatch[1]}` };
    }
    const aiApprovalDecideMatch = /^\/admin\/ai\/approvals\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/decide$/.exec(url.pathname);
    if (aiApprovalDecideMatch) {
      const denied = await denyWithoutPermission(client, orgId, memberId, "approvals.decide");
      if (denied) return denied;
      try {
        await decideApproval(client, orgId, aiApprovalDecideMatch[1], form.get("decision"));
      } catch (err) {
        return aiApprovalPage(client, orgId, aiApprovalDecideMatch[1], err.message);
      }
      return { status: 303, redirect: "/admin/ai" };
    }
    const aiAlertAckMatch = /^\/admin\/ai\/alerts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/acknowledge$/.exec(url.pathname);
    if (aiAlertAckMatch) {
      try {
        await transitionAlert(client, orgId, aiAlertAckMatch[1], "acknowledged");
      } catch (err) {
        return aiAlertPage(client, orgId, aiAlertAckMatch[1], err.message);
      }
      return { status: 303, redirect: "/admin/ai" };
    }
    const aiAlertResolveMatch = /^\/admin\/ai\/alerts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/.exec(url.pathname);
    if (aiAlertResolveMatch) {
      try {
        await transitionAlert(client, orgId, aiAlertResolveMatch[1], "resolved");
      } catch (err) {
        return aiAlertPage(client, orgId, aiAlertResolveMatch[1], err.message);
      }
      return { status: 303, redirect: "/admin/ai" };
    }
    if (url.pathname === "/admin/analytics/quality/run") return runQualityChecksRoute(client, orgId, memberId, traceId);
    if (url.pathname === "/admin/analytics/custom") return customCreateRoute(client, orgId, { form, memberId, traceId });
    const customDeleteMatch = /^\/admin\/analytics\/custom\/([0-9a-f-]{36})\/delete$/.exec(url.pathname);
    if (customDeleteMatch) return customDeleteRoute(client, orgId, { form, memberId, traceId, reportId: customDeleteMatch[1] });
    if (url.pathname === "/admin/settlements/import") return importSettlementRoute(client, orgId, memberId, form, traceId);
    if (url.pathname === "/admin/imports/upload") return importUploadRoute(client, orgId, { upload, memberId, traceId });
    const importActionMatch = /^\/admin\/imports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(validate|commit|rollback|retry)$/.exec(url.pathname);
    if (importActionMatch) {
      const [, jobId, action] = importActionMatch;
      if (action === "validate") return importValidateRoute(client, orgId, jobId, { memberId, traceId });
      if (action === "commit") return importCommitRoute(client, orgId, jobId, { form, memberId, traceId });
      if (action === "rollback") return importRollbackRoute(client, orgId, jobId, { memberId, traceId });
      if (action === "retry") return importRetryRoute(client, orgId, jobId, { memberId, traceId });
    }
    const settlementResolveMatch = /^\/admin\/settlements\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/.exec(url.pathname);
    if (settlementResolveMatch) return resolveSettlementRoute(client, orgId, memberId, settlementResolveMatch[1], form, traceId);
    const settlementReconcileMatch = /^\/admin\/settlements\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reconcile$/.exec(url.pathname);
    if (settlementReconcileMatch) return reconcileSettlementRoute(client, orgId, memberId, settlementReconcileMatch[1], traceId);
    const chargebackResolveMatch = /^\/admin\/chargebacks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resolve$/.exec(url.pathname);
    if (chargebackResolveMatch) return resolveChargebackRoute(client, orgId, memberId, chargebackResolveMatch[1], form, traceId);
    if (url.pathname === "/admin/stores/niches") return proposeNicheRoute(client, orgId, { form, memberId, traceId });
    const nicheAcceptMatch = /^\/admin\/stores\/niches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/accept$/.exec(url.pathname);
    if (nicheAcceptMatch) return acceptNicheRoute(client, orgId, { nicheId: nicheAcceptMatch[1], form, memberId, traceId });
    const nicheRejectMatch = /^\/admin\/stores\/niches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reject$/.exec(url.pathname);
    if (nicheRejectMatch) return rejectNicheRoute(client, orgId, { nicheId: nicheRejectMatch[1], memberId, traceId });
    const storeTransitionMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/transition$/.exec(url.pathname);
    if (storeTransitionMatch) return transitionStoreRoute(client, orgId, { storeId: storeTransitionMatch[1], form, memberId, traceId });
    const stageStoreMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/stage$/.exec(url.pathname);
    if (stageStoreMatch) return stageStoreRoute(client, orgId, { storeId: stageStoreMatch[1], memberId, traceId });
    const publishStoreMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/publish$/.exec(url.pathname);
    if (publishStoreMatch) return publishStoreRoute(client, orgId, { storeId: publishStoreMatch[1], memberId, traceId });
    const rollbackStoreMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/rollback$/.exec(url.pathname);
    if (rollbackStoreMatch) return rollbackStoreRoute(client, orgId, { storeId: rollbackStoreMatch[1], memberId, traceId });
    const verifyDomainMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/domains\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/verify$/.exec(url.pathname);
    if (verifyDomainMatch) return verifyDomainRoute(client, orgId, { storeId: verifyDomainMatch[1], domainId: verifyDomainMatch[2], form, memberId, traceId });
    const pspCreateMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/psp$/.exec(url.pathname);
    if (pspCreateMatch) return configurePspRoute(client, orgId, { storeId: pspCreateMatch[1], form, memberId, traceId });
    const pspActionMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/psp\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|disable)$/.exec(url.pathname);
    if (pspActionMatch) return pspActionRoute(client, orgId, { storeId: pspActionMatch[1], configId: pspActionMatch[2], action: pspActionMatch[3], memberId, traceId });
    const policyCreateMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/policies$/.exec(url.pathname);
    if (policyCreateMatch) return generatePolicyRoute(client, orgId, { storeId: policyCreateMatch[1], form, memberId, traceId });
    const policyActionMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/policies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|unpublish)$/.exec(url.pathname);
    if (policyActionMatch) return policyActionRoute(client, orgId, { storeId: policyActionMatch[1], policyId: policyActionMatch[2], action: policyActionMatch[3], memberId, traceId });
    const seoRunMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/seo$/.exec(url.pathname);
    if (seoRunMatch) return runSeoRoute(client, orgId, { storeId: seoRunMatch[1], memberId, traceId });
    const qaRunMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/qa$/.exec(url.pathname);
    if (qaRunMatch) return runQaRoute(client, orgId, { storeId: qaRunMatch[1], memberId, traceId });
    const budgetCreateMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/budgets$/.exec(url.pathname);
    if (budgetCreateMatch) return createBudgetRoute(client, orgId, { storeId: budgetCreateMatch[1], form, memberId, traceId });
    const budgetActionMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/budgets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|pause)$/.exec(url.pathname);
    if (budgetActionMatch) return budgetActionRoute(client, orgId, { storeId: budgetActionMatch[1], budgetId: budgetActionMatch[2], action: budgetActionMatch[3], memberId, traceId });
    const isolationRunMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/isolation$/.exec(url.pathname);
    if (isolationRunMatch) return runIsolationRoute(client, orgId, { storeId: isolationRunMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/b2b/companies") return createCompanyRoute(client, orgId, { form, memberId, traceId });
    const companyActionMatch = /^\/admin\/b2b\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|suspend)$/.exec(url.pathname);
    if (companyActionMatch) return companyActionRoute(client, orgId, { companyId: companyActionMatch[1], action: companyActionMatch[2], memberId, traceId });
    const contactCreateMatch = /^\/admin\/b2b\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/contacts$/.exec(url.pathname);
    if (contactCreateMatch) return addContactRoute(client, orgId, { companyId: contactCreateMatch[1], form, memberId, traceId });
    const priceListCreateMatch = /^\/admin\/b2b\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/price-lists$/.exec(url.pathname);
    if (priceListCreateMatch) return createPriceListRoute(client, orgId, { companyId: priceListCreateMatch[1], form, memberId, traceId });
    const priceListItemMatch = /^\/admin\/b2b\/price-lists\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/items$/.exec(url.pathname);
    if (priceListItemMatch) return priceListItemRoute(client, orgId, { priceListId: priceListItemMatch[1], form, memberId, traceId });
    const priceListActionMatch = /^\/admin\/b2b\/price-lists\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|archive)$/.exec(url.pathname);
    if (priceListActionMatch) return priceListActionRoute(client, orgId, { priceListId: priceListActionMatch[1], action: priceListActionMatch[2], memberId, traceId });
    const rfqCreateMatch = /^\/admin\/b2b\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/rfqs$/.exec(url.pathname);
    if (rfqCreateMatch) return createRfqRoute(client, orgId, { companyId: rfqCreateMatch[1], form, memberId, traceId });
    const rfqActionMatch = /^\/admin\/b2b\/rfqs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(submit|decline)$/.exec(url.pathname);
    if (rfqActionMatch) return rfqActionRoute(client, orgId, { rfqId: rfqActionMatch[1], action: rfqActionMatch[2], memberId, traceId });
    const quotationCreateMatch = /^\/admin\/b2b\/rfqs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/quotations$/.exec(url.pathname);
    if (quotationCreateMatch) return createQuotationRoute(client, orgId, { rfqId: quotationCreateMatch[1], form, memberId, traceId });
    const quotationActionMatch = /^\/admin\/b2b\/quotations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(send|accept|decline)$/.exec(url.pathname);
    if (quotationActionMatch) return quotationActionRoute(client, orgId, { quotationId: quotationActionMatch[1], action: quotationActionMatch[2], memberId, traceId });
    const poCreateMatch = /^\/admin\/b2b\/quotations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/purchase-orders$/.exec(url.pathname);
    if (poCreateMatch) return createPurchaseOrderRoute(client, orgId, { quotationId: poCreateMatch[1], memberId, traceId });
    const poActionMatch = /^\/admin\/b2b\/purchase-orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(submit|approve|reject|cancel|convert)$/.exec(url.pathname);
    if (poActionMatch) return poActionRoute(client, orgId, { poId: poActionMatch[1], action: poActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/b2b/agents") return createAgentRoute(client, orgId, { form, memberId, traceId });
    const assignAgentMatch = /^\/admin\/b2b\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/assign-agent$/.exec(url.pathname);
    if (assignAgentMatch) return assignAgentRoute(client, orgId, { companyId: assignAgentMatch[1], form, memberId, traceId });
    const payCommissionMatch = /^\/admin\/b2b\/commissions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/pay$/.exec(url.pathname);
    if (payCommissionMatch) return payCommissionRoute(client, orgId, { commissionId: payCommissionMatch[1], memberId, traceId });
    if (url.pathname === "/admin/promotions") return createPromotionRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/d2c/recommendations/compute") return computeRecommendationsRoute(client, orgId, { form, memberId, traceId });
    const recActionMatch = /^\/admin\/d2c\/recommendations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|pause)$/.exec(url.pathname);
    if (recActionMatch) return recommendationActionRoute(client, orgId, { recommendationId: recActionMatch[1], action: recActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/d2c/bundles/propose") return proposeBundlesRoute(client, orgId, { form, memberId, traceId });
    const bundleActionMatch = /^\/admin\/d2c\/bundles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(submit|approve|reject)$/.exec(url.pathname);
    if (bundleActionMatch) return bundleActionRoute(client, orgId, { bundleId: bundleActionMatch[1], action: bundleActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/d2c/subscriptions/run") return runSubscriptionChargesRoute(client, orgId, { form, memberId, traceId });
    const subActionMatch = /^\/admin\/d2c\/subscriptions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(pause|cancel)$/.exec(url.pathname);
    if (subActionMatch) return subscriptionActionRoute(client, orgId, { subscriptionId: subActionMatch[1], action: subActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/d2c/price-rules") return createPriceRuleRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/d2c/price-rules/apply") return applyPriceRulesRoute(client, orgId, { form, memberId, traceId });
    const priceRuleActionMatch = /^\/admin\/d2c\/price-rules\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(freeze|unfreeze)$/.exec(url.pathname);
    if (priceRuleActionMatch) return priceRuleActionRoute(client, orgId, { ruleId: priceRuleActionMatch[1], action: priceRuleActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/d2c/experiments") return createD2cExperimentRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/vendors") return createVendorRoute(client, orgId, { form, memberId, traceId });
    const vendorActionMatch = /^\/admin\/vendors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|suspend)$/.exec(url.pathname);
    if (vendorActionMatch) return vendorActionRoute(client, orgId, { vendorId: vendorActionMatch[1], action: vendorActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/vendors/offers") return createVendorOfferRoute(client, orgId, { form, memberId, traceId });
    const vendorOfferActionMatch = /^\/admin\/vendors\/offers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|pause|archive)$/.exec(url.pathname);
    if (vendorOfferActionMatch) return vendorOfferActionRoute(client, orgId, { offerId: vendorOfferActionMatch[1], action: vendorOfferActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/vendors/commissions/compute") return computeVendorCommissionsRoute(client, orgId, { form, memberId, traceId });
    const vendorCommissionPayMatch = /^\/admin\/vendors\/commissions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/pay$/.exec(url.pathname);
    if (vendorCommissionPayMatch) return vendorCommissionPayRoute(client, orgId, { commissionId: vendorCommissionPayMatch[1], memberId, traceId });
    if (url.pathname === "/admin/vendors/commissions/reconcile") return vendorCommissionReconcileRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/vendors/resellers") return createResellerRoute(client, orgId, { form, memberId, traceId });
    const resellerActionMatch = /^\/admin\/vendors\/resellers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|suspend)$/.exec(url.pathname);
    if (resellerActionMatch) return resellerActionRoute(client, orgId, { resellerId: resellerActionMatch[1], action: resellerActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/vendors/resellers/prices") return setResellerPriceRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/vendors/resellers/orders") return createResellerOrderRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/vendors/affiliates") return createAffiliateRoute(client, orgId, { form, memberId, traceId });
    const affiliateActionMatch = /^\/admin\/vendors\/affiliates\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|suspend)$/.exec(url.pathname);
    if (affiliateActionMatch) return affiliateActionRoute(client, orgId, { affiliateId: affiliateActionMatch[1], action: affiliateActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/vendors/gifts") return createGiftOrderRoute(client, orgId, { form, memberId, traceId });
    const giftActionMatch = /^\/admin\/vendors\/gifts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(submit|fulfill)$/.exec(url.pathname);
    if (giftActionMatch) return giftOrderActionRoute(client, orgId, { giftOrderId: giftActionMatch[1], action: giftActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/vendors/pos") return createPosOrderRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/strategy") return evaluateStrategyRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/strategy/flags") return setStrategyFlagRoute(client, orgId, { form, memberId, traceId });
    const strategyGradeMatch = /^\/admin\/strategy\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/grade$/.exec(url.pathname);
    if (strategyGradeMatch) return gradeStrategyRoute(client, orgId, { evaluationId: strategyGradeMatch[1], memberId, traceId });
    if (url.pathname === "/admin/videos") return createVideoRoute(client, orgId, { form, memberId, traceId });
    const videoActionMatch = /^\/admin\/videos\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|publish|reject)$/.exec(url.pathname);
    if (videoActionMatch) return setVideoStatusRoute(client, orgId, { videoId: videoActionMatch[1], action: videoActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p1/competitors") return p1CreateCompetitorRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/p1/competitors/prices") return p1RecordCompetitorPriceRoute(client, orgId, { form, memberId, traceId });
    const p1CompetitorActionMatch = /^\/admin\/p1\/competitors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(archive)$/.exec(url.pathname);
    if (p1CompetitorActionMatch) return p1CompetitorActionRoute(client, orgId, { competitorId: p1CompetitorActionMatch[1], action: p1CompetitorActionMatch[2], memberId, traceId });
    const p1PriceEventActionMatch = /^\/admin\/p1\/competitors\/events\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|dismiss)$/.exec(url.pathname);
    if (p1PriceEventActionMatch) return p1PriceEventActionRoute(client, orgId, { eventId: p1PriceEventActionMatch[1], action: p1PriceEventActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p1/demand/forecasts") return p1GenerateForecastRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/p1/demand/stockouts") return p1CheckStockoutsRoute(client, orgId, { form, memberId, traceId });
    const p1WarningActionMatch = /^\/admin\/p1\/demand\/warnings\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|resolve)$/.exec(url.pathname);
    if (p1WarningActionMatch) return p1StockoutWarningActionRoute(client, orgId, { warningId: p1WarningActionMatch[1], action: p1WarningActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p1/negotiations") return p1CreateNegotiationRoute(client, orgId, { form, memberId, traceId });
    const p1NegotiationActionMatch = /^\/admin\/p1\/negotiations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(propose|counter|accept|reject|expire)$/.exec(url.pathname);
    if (p1NegotiationActionMatch) return p1NegotiationActionRoute(client, orgId, { negotiationId: p1NegotiationActionMatch[1], action: p1NegotiationActionMatch[2], form, memberId, traceId });
    if (url.pathname === "/admin/p1/creatives") return p1CreateCreativeRoute(client, orgId, { form, memberId, traceId });
    const p1CreativeVariantMatch = /^\/admin\/p1\/creatives\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/variants$/.exec(url.pathname);
    if (p1CreativeVariantMatch) return p1AddCreativeVariantRoute(client, orgId, { creativeId: p1CreativeVariantMatch[1], form, memberId, traceId });
    const p1CreativeResultMatch = /^\/admin\/p1\/creatives\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/results$/.exec(url.pathname);
    if (p1CreativeResultMatch) return p1RecordCreativeResultRoute(client, orgId, { creativeId: p1CreativeResultMatch[1], form, memberId, traceId });
    const p1CreativeActionMatch = /^\/admin\/p1\/creatives\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|activate|pause|archive)$/.exec(url.pathname);
    if (p1CreativeActionMatch) return p1CreativeActionRoute(client, orgId, { creativeId: p1CreativeActionMatch[1], action: p1CreativeActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p1/clv/cohorts") return p1ComputeCohortsRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/p1/clv/signals") return p1DetectChurnSignalsRoute(client, orgId, { form, memberId, traceId });
    const p1ChurnActionMatch = /^\/admin\/p1\/clv\/signals\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(action|dismiss)$/.exec(url.pathname);
    if (p1ChurnActionMatch) return p1ChurnSignalActionRoute(client, orgId, { signalId: p1ChurnActionMatch[1], action: p1ChurnActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p1/cross-store/scores") return p1ScoreStoresRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/p1/cross-store/allocations") return p1ProposeAllocationRoute(client, orgId, { form, memberId, traceId });
    const p1AllocationActionMatch = /^\/admin\/p1\/cross-store\/allocations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|execute)$/.exec(url.pathname);
    if (p1AllocationActionMatch) return p1AllocationActionRoute(client, orgId, { allocationId: p1AllocationActionMatch[1], action: p1AllocationActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p2/brand/checks") return p2RunBrandChecksRoute(client, orgId, { form, memberId, traceId });
    const p2BrandCheckActionMatch = /^\/admin\/p2\/brand\/checks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(acknowledge|dismiss)$/.exec(url.pathname);
    if (p2BrandCheckActionMatch) return p2BrandCheckActionRoute(client, orgId, { checkId: p2BrandCheckActionMatch[1], action: p2BrandCheckActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p2/quality/compute") return p2ComputeQualityRoute(client, orgId, { form, memberId, traceId });
    const p2QualityReviewMatch = /^\/admin\/p2\/quality\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/review$/.exec(url.pathname);
    if (p2QualityReviewMatch) return p2ReviewQualityRoute(client, orgId, { qualityId: p2QualityReviewMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/p2/profit/opportunities") return p2CreateOpportunityRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/p2/profit/plans") return p2BuildPlanRoute(client, orgId, { form, memberId, traceId });
    const p2AllocationActionMatch = /^\/admin\/p2\/profit\/allocations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|execute)$/.exec(url.pathname);
    if (p2AllocationActionMatch) return p2AllocationActionRoute(client, orgId, { allocationId: p2AllocationActionMatch[1], action: p2AllocationActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/p2/lab/scenarios") return p2CreateScenarioRoute(client, orgId, { form, memberId, traceId });
    const p2RunScenarioMatch = /^\/admin\/p2\/lab\/scenarios\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/run$/.exec(url.pathname);
    if (p2RunScenarioMatch) return p2RunScenarioRoute(client, orgId, { scenarioId: p2RunScenarioMatch[1], memberId, traceId });
    if (url.pathname === "/admin/p2/tenants") return p2ProvisionTenantRoute(client, orgId, { form, memberId, traceId });
    const p2TenantPlanMatch = /^\/admin\/p2\/tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/plan$/.exec(url.pathname);
    if (p2TenantPlanMatch) return p2TenantPlanRoute(client, orgId, { tenantId: p2TenantPlanMatch[1], form, memberId, traceId });
    const p2TenantActionMatch = /^\/admin\/p2\/tenants\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(suspend|cancel)$/.exec(url.pathname);
    if (p2TenantActionMatch) return p2TenantActionRoute(client, orgId, { tenantId: p2TenantActionMatch[1], action: p2TenantActionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/agentic/gateway") return agenticGatewayRoute(client, orgId, { form, memberId, traceId });
    const agenticSessionCancelMatch = /^\/admin\/agentic\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/.exec(url.pathname);
    if (agenticSessionCancelMatch) return agenticSessionCancelRoute(client, orgId, { sessionId: agenticSessionCancelMatch[1], memberId, traceId });
    const agenticCheckoutCancelMatch = /^\/admin\/agentic\/checkouts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/cancel$/.exec(url.pathname);
    if (agenticCheckoutCancelMatch) return agenticCheckoutCancelRoute(client, orgId, { sessionId: agenticCheckoutCancelMatch[1], memberId, traceId });
    if (url.pathname === "/admin/agentic/tokens") return agenticIssueTokenRoute(client, orgId, { form, memberId, traceId });
    const agenticTokenRevokeMatch = /^\/admin\/agentic\/tokens\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/.exec(url.pathname);
    if (agenticTokenRevokeMatch) return agenticRevokeTokenRoute(client, orgId, { tokenId: agenticTokenRevokeMatch[1], memberId, traceId });
    if (url.pathname === "/admin/agentic/webhooks") return agenticEmitWebhookRoute(client, orgId, { form, memberId, traceId });
    const agenticWebhookDeliverMatch = /^\/admin\/agentic\/webhooks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/deliver$/.exec(url.pathname);
    if (agenticWebhookDeliverMatch) return agenticWebhookDeliverRoute(client, orgId, { webhookId: agenticWebhookDeliverMatch[1], memberId, traceId });
    const agenticWebhookAcknowledgeMatch = /^\/admin\/agentic\/webhooks\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/acknowledge$/.exec(url.pathname);
    if (agenticWebhookAcknowledgeMatch) return agenticWebhookAcknowledgeRoute(client, orgId, { webhookId: agenticWebhookAcknowledgeMatch[1], memberId, traceId });

    const brandKitCreateMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/brand-kits$/.exec(url.pathname);
    if (brandKitCreateMatch) return createBrandKitRoute(client, orgId, { storeId: brandKitCreateMatch[1], form, memberId, traceId });
    const brandKitActionMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/brand-kits\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|apply)$/.exec(url.pathname);
    if (brandKitActionMatch) return brandKitActionRoute(client, orgId, { storeId: brandKitActionMatch[1], kitId: brandKitActionMatch[2], action: brandKitActionMatch[3], memberId, traceId });
    const storePageCreateMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/pages$/.exec(url.pathname);
    if (storePageCreateMatch) return createStorePageRoute(client, orgId, { storeId: storePageCreateMatch[1], form, memberId, traceId });
    const storePageActionMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/pages\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(publish|unpublish)$/.exec(url.pathname);
    if (storePageActionMatch) return storePageActionRoute(client, orgId, { storeId: storePageActionMatch[1], pageId: storePageActionMatch[2], action: storePageActionMatch[3], memberId, traceId });
    if (url.pathname === "/admin/themes") return saveLibraryThemeRoute(client, orgId, { form, memberId, traceId, storeId: null });
    const applyThemeMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/theme$/.exec(url.pathname);
    if (applyThemeMatch) return applyThemeRoute(client, orgId, { storeId: applyThemeMatch[1], form, memberId, traceId });
    // --- Wave 0067 (Builder B): curated boxes / live commerce / distributors / PIM verticals ---
    if (url.pathname === "/admin/boxes") return boxCreateRoute(client, orgId, { form, memberId, traceId });
    const s67bBoxMatch = /^\/admin\/boxes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(activate|archive)$/.exec(url.pathname);
    if (s67bBoxMatch) return boxStatusRoute(client, orgId, { boxId: s67bBoxMatch[1], action: s67bBoxMatch[2], memberId, traceId });
    if (url.pathname === "/admin/live/events") return liveEventCreateRoute(client, orgId, { form, memberId, traceId });
    const s67bLiveMatch = /^\/admin\/live\/events\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(go-live|end|replay|cancel)$/.exec(url.pathname);
    if (s67bLiveMatch) return liveEventStatusRoute(client, orgId, { eventId: s67bLiveMatch[1], action: s67bLiveMatch[2], memberId, traceId });
    if (url.pathname === "/admin/live/events/pin") return livePinRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/live/events/unpin") return liveUnpinRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/partners/distributors/tiers") return distributorTierCreateRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/partners/distributors") return distributorCreateRoute(client, orgId, { form, memberId, traceId });
    const s67bDistMatch = /^\/admin\/partners\/distributors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(approve|reject|suspend|reactivate|close)$/.exec(url.pathname);
    if (s67bDistMatch) return distributorStatusRoute(client, orgId, { distributorId: s67bDistMatch[1], action: s67bDistMatch[2], memberId, traceId });
    if (url.pathname === "/admin/pim/verticals/seed") return verticalSeedRoute(client, orgId, { memberId, traceId });
    if (url.pathname === "/admin/pim/verticals/apply") return verticalApplyRoute(client, orgId, { form, memberId, traceId });
    const s67bPodMatch = /^\/admin\/pim\/verticals\/pod-artwork\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/approve$/.exec(url.pathname);
    if (s67bPodMatch) return podArtworkApproveRoute(client, orgId, { productId: s67bPodMatch[1], form, memberId, traceId });
    // Wave 0067 (Builder D): §63 closure status + substitute proposals.
    const s67dAcceptanceMatch = /^\/admin\/acceptance\/(\d+)\/mark$/.exec(url.pathname);
    if (s67dAcceptanceMatch) return acceptanceMarkRoute(client, orgId, { itemId: s67dAcceptanceMatch[1], status: form.get("status"), note: form.get("note"), memberId, traceId });
    const s67dSubstituteMatch = /^\/admin\/substitutes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(accept|reject|cancel)$/.exec(url.pathname);
    if (s67dSubstituteMatch) {
      const proposalId = s67dSubstituteMatch[1];
      if (s67dSubstituteMatch[2] === "accept") return substituteAcceptRoute(client, orgId, { proposalId, memberId, traceId });
      if (s67dSubstituteMatch[2] === "reject") return substituteRejectRoute(client, orgId, { proposalId, memberId, traceId });
      return substituteCancelRoute(client, orgId, { proposalId, memberId, traceId });
    }
    // --- Wave 0067 (Builder A): B2B2C + preorder/backorder + digital ---
    if (url.pathname === "/admin/b2b2c/channels") return b2b2cChannelCreateRoute(client, orgId, { form, memberId, traceId });
    const s67aChannelMatch = /^\/admin\/b2b2c\/channels\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(suspend|close|reactivate)$/.exec(url.pathname);
    if (s67aChannelMatch) return b2b2cChannelStatusRoute(client, orgId, { channelId: s67aChannelMatch[1], action: s67aChannelMatch[2], memberId, traceId });
    const s67aOrderMatch = /^\/admin\/b2b2c\/orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(fulfil|dispute|settle)$/.exec(url.pathname);
    if (s67aOrderMatch) return b2b2cOrderStatusRoute(client, orgId, { orderId: s67aOrderMatch[1], action: s67aOrderMatch[2], memberId, traceId });
    if (url.pathname === "/admin/preorders/availability") return preorderAvailabilityRoute(client, orgId, { form, memberId, traceId });
    const s67aPreorderMatch = /^\/admin\/preorders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(capture|cancel)$/.exec(url.pathname);
    if (s67aPreorderMatch) {
      if (s67aPreorderMatch[2] === "capture") return preorderCaptureRoute(client, orgId, { reservationId: s67aPreorderMatch[1], memberId, traceId });
      return preorderCancelRoute(client, orgId, { reservationId: s67aPreorderMatch[1], memberId, traceId });
    }
    if (url.pathname === "/admin/preorders/expire") return preorderExpireRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/digital/products/mark-digital") return digitalMarkRoute(client, orgId, { form, memberId, traceId });
    const s67aDigitalMatch = /^\/admin\/digital\/deliveries\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/revoke$/.exec(url.pathname);
    if (s67aDigitalMatch) return digitalRevokeRoute(client, orgId, { deliveryId: s67aDigitalMatch[1], memberId, traceId });
    // --- Wave 0067 (Builder C): B2B depth + EDI + marketplace connectors ---
    if (url.pathname === "/admin/b2b/branches") return branchCreateRoute(client, orgId, { form, memberId, traceId });
    const s67cBranchMatch = /^\/admin\/b2b\/branches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/roles$/.exec(url.pathname);
    if (s67cBranchMatch) return branchRolesRoute(client, orgId, { branchId: s67cBranchMatch[1], form, memberId, traceId });
    if (url.pathname === "/admin/b2b/proforma") return proformaIssueRoute(client, orgId, { form, memberId, traceId });
    const s67cProformaMatch = /^\/admin\/b2b\/proforma\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(convert|void)$/.exec(url.pathname);
    if (s67cProformaMatch) {
      if (s67cProformaMatch[2] === "convert") return proformaConvertRoute(client, orgId, { proformaId: s67cProformaMatch[1], form, memberId, traceId });
      return proformaVoidRoute(client, orgId, { proformaId: s67cProformaMatch[1], memberId, traceId });
    }
    if (url.pathname === "/admin/b2b/contracts") return contractCreateRoute(client, orgId, { form, memberId, traceId });
    const s67cContractMatch = /^\/admin\/b2b\/contracts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(submit|approve|reject|terminate)$/.exec(url.pathname);
    if (s67cContractMatch) return contractActionRoute(client, orgId, { contractId: s67cContractMatch[1], action: s67cContractMatch[2], memberId, traceId });
    const s67cCollectionMatch = /^\/admin\/b2b\/collections\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(contact|promise|collect|write-off)$/.exec(url.pathname);
    if (s67cCollectionMatch) return collectionActionRoute(client, orgId, { caseId: s67cCollectionMatch[1], action: s67cCollectionMatch[2], memberId, traceId });
    if (url.pathname === "/admin/b2b/edi/receive") return ediReceiveRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/b2b/edi/import") return ediImportRoute(client, orgId, { form, memberId, traceId });
    const s67cEdiMatch = /^\/admin\/b2b\/edi\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(send|acknowledge|process)$/.exec(url.pathname);
    if (s67cEdiMatch) return ediActionRoute(client, orgId, { docId: s67cEdiMatch[1], action: s67cEdiMatch[2], memberId, traceId });
    if (url.pathname === "/admin/marketplace/connectors") return connectorRecordRoute(client, orgId, { form, memberId, traceId });
    if (url.pathname === "/admin/marketplace/connectors/verify") return connectorVerifyRoute(client, orgId, { memberId, traceId });
    return { status: 404, html: "<h1>Not found</h1>" };
  }
  if (req.method !== "GET") return { status: 404, html: "<h1>Not found</h1>" };
  if (url.pathname === "/admin") return dashboard(client, orgId);
  // --- Wave 0064 ---
  if (url.pathname === "/admin/pim") return pimHubPage(client, orgId, url, { memberId });
  const pimProductMatch = /^\/admin\/pim\/product\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (pimProductMatch) return pimProductPage(client, orgId, pimProductMatch[1], url, { memberId });
  if (url.pathname === "/admin/merchandising") return merchHubPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/saas") return saasHubPage(client, orgId, url, { memberId });
  const saasSubPageMatch = /^\/admin\/saas\/subscriptions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (saasSubPageMatch) return saasSubscriptionPage(client, orgId, saasSubPageMatch[1], { memberId });
  const saasInvPageMatch = /^\/admin\/saas\/invoices\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (saasInvPageMatch) return saasInvoicePage(client, orgId, saasInvPageMatch[1], { memberId });
  const saasKycPageMatch = /^\/admin\/saas\/kyc\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (saasKycPageMatch) return saasKycPage(client, orgId, saasKycPageMatch[1], { memberId });
  if (url.pathname === "/admin/api-keys") return apiKeysPage(client, orgId, url, { memberId });
  const apiKeyPageMatch = /^\/admin\/api-keys\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (apiKeyPageMatch) return apiKeyDetailPage(client, orgId, apiKeyPageMatch[1], { memberId });
  if (url.pathname === "/admin/partners") return partnersPage(client, orgId, url, { memberId });
  const partnerVendorMatch = /^\/admin\/partners\/vendors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (partnerVendorMatch) return partnerVendorPage(client, orgId, partnerVendorMatch[1], { memberId });
  const partnerCreatorMatch = /^\/admin\/partners\/creators\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (partnerCreatorMatch) return partnerCreatorPage(client, orgId, partnerCreatorMatch[1], { memberId });
  if (url.pathname === "/admin/apps") return appsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/stores") return storesPage(client, orgId, url);
  const storeMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (storeMatch) return storeDetail(client, orgId, storeMatch[1]);
  if (url.pathname === "/admin/products") return productsPage(client, orgId, url);
  if (url.pathname === "/admin/orders") return ordersPage(client, orgId, url);
  if (url.pathname === "/admin/size-charts") return sizeChartsPage(client, orgId, url);
  if (url.pathname === "/admin/size-charts/new") return newSizeChartPage(client, orgId, url);
  const chartDetailMatch = /^\/admin\/size-charts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (chartDetailMatch) return sizeChartDetailPage(client, orgId, chartDetailMatch[1]);
  if (url.pathname === "/admin/a-plus") return aPlusPage(client, orgId, url);
  if (url.pathname === "/admin/a-plus/new") return newAPlusPage(client, orgId, url);
  const aPlusDetailMatch = /^\/admin\/a-plus\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aPlusDetailMatch) return aPlusDetailPage(client, orgId, aPlusDetailMatch[1]);
  if (url.pathname === "/admin/locales") return localesPage(client, orgId, url);
  if (url.pathname === "/admin/translations") return translationsPage(client, orgId, url);
  if (url.pathname === "/admin/translations/new") return newTranslationPage(client, orgId, url);
  const translationDetailMatch = /^\/admin\/translations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (translationDetailMatch) return translationDetailPage(client, orgId, translationDetailMatch[1]);
  if (url.pathname === "/admin/competitors") return competitorsPage(client, orgId, url);
  if (url.pathname === "/admin/competitors/new") return newCompetitorPage(client, orgId, url);
  const competitorDetailMatch = /^\/admin\/competitors\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (competitorDetailMatch) return competitorDetailPage(client, orgId, competitorDetailMatch[1]);
  const competitorReportDetailMatch = /^\/admin\/competitor-reports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (competitorReportDetailMatch) return competitorReportDetailPage(client, orgId, competitorReportDetailMatch[1]);
  if (url.pathname === "/admin/voice") return voicePage(client, orgId, url);
  if (url.pathname === "/admin/voice/new") return newVoicePage(client, orgId, url);
  // Wave 0068 (Builder C): Voice AI session detail.
  const voiceAiSessionMatch = /^\/admin\/voice\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (voiceAiSessionMatch) return voiceAiSessionPage(client, orgId, voiceAiSessionMatch[1]);
  const voiceDetailMatch = /^\/admin\/voice\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (voiceDetailMatch) return voiceDetailPage(client, orgId, voiceDetailMatch[1]);
  if (url.pathname === "/admin/b2b") return b2bPage(client, orgId, url);
  if (url.pathname === "/admin/d2c") return d2cPage(client, orgId, url);
  if (url.pathname === "/admin/vendors") return vendorsPage(client, orgId, url);
  if (url.pathname === "/admin/strategy") return strategyPage(client, orgId, url);
  if (url.pathname === "/admin/videos") return videosPage(client, orgId, url);
  if (url.pathname === "/admin/p1") return p1HubPage(client, orgId, url);
  if (url.pathname === "/admin/p1/competitors") return p1CompetitorsPage(client, orgId, url);
  if (url.pathname === "/admin/p1/demand") return p1DemandPage(client, orgId, url);
  if (url.pathname === "/admin/p1/negotiations") return p1NegotiationsPage(client, orgId, url);
  if (url.pathname === "/admin/p1/creatives") return p1CreativesPage(client, orgId, url);
  if (url.pathname === "/admin/p1/clv") return p1ClvPage(client, orgId, url);
  if (url.pathname === "/admin/p1/cross-store") return p1CrossStorePage(client, orgId, url);
  const p1NegotiationDetailMatch = /^\/admin\/p1\/negotiations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (p1NegotiationDetailMatch) return p1NegotiationDetailPage(client, orgId, p1NegotiationDetailMatch[1]);
  const p1CreativeDetailMatch = /^\/admin\/p1\/creatives\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (p1CreativeDetailMatch) return p1CreativeDetailPage(client, orgId, p1CreativeDetailMatch[1]);
  if (url.pathname === "/admin/p2") return p2HubPage(client, orgId, url);
  if (url.pathname === "/admin/p2/brand") return p2BrandPage(client, orgId, url);
  if (url.pathname === "/admin/p2/quality") return p2QualityPage(client, orgId, url);
  if (url.pathname === "/admin/p2/profit") return p2ProfitPage(client, orgId, url);
  if (url.pathname === "/admin/p2/lab") return p2LabPage(client, orgId, url);
  if (url.pathname === "/admin/p2/tenants") return p2TenantsPage(client, orgId, url);
  if (url.pathname === "/admin/agentic") return agenticHubPage(client, orgId, url);
  if (url.pathname === "/admin/agentic/gateway") return agenticGatewayPage(client, orgId, url);
  if (url.pathname === "/admin/agentic/sessions") return agenticSessionsPage(client, orgId, url);
  if (url.pathname === "/admin/agentic/checkouts") return agenticCheckoutsPage(client, orgId, url);
  if (url.pathname === "/admin/agentic/tokens") return agenticTokensPage(client, orgId, url);
  if (url.pathname === "/admin/agentic/webhooks") return agenticWebhooksPage(client, orgId, url);
  if (url.pathname === "/admin/agentic/analytics") return agenticAnalyticsPage(client, orgId, url);

  const strategyDetailMatch = /^\/admin\/strategy\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (strategyDetailMatch) return strategyDetailPage(client, orgId, strategyDetailMatch[1]);
  const b2bCompanyMatch = /^\/admin\/b2b\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (b2bCompanyMatch) return b2bCompanyPage(client, orgId, b2bCompanyMatch[1]);
  if (url.pathname === "/admin/ads") return adsPage(client, orgId, url);
  if (url.pathname === "/admin/ads/new") return newCampaignPage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub") return adsHubPage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub/providers") return adsHubProvidersPage(client, orgId, url);
  const adsHubProviderMatch = /^\/admin\/ads\/hub\/providers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (adsHubProviderMatch) return adsHubProviderDetailPage(client, orgId, adsHubProviderMatch[1]);
  if (url.pathname === "/admin/ads/hub/feeds") return adsHubFeedsPage(client, orgId, url);
  const adsHubFeedMatch = /^\/admin\/ads\/hub\/feeds\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (adsHubFeedMatch) return adsHubFeedDetailPage(client, orgId, adsHubFeedMatch[1]);
  if (url.pathname === "/admin/ads/hub/tracking") return adsHubTrackingPage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub/campaigns") return adsHubCampaignsPage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub/performance") return adsHubPerformancePage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub/attribution") return adsHubAttributionPage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub/optimizations") return adsHubOptimizationsPage(client, orgId, url);
  if (url.pathname === "/admin/ads/hub/monitoring") return adsHubMonitoringPage(client, orgId, url);
  if (url.pathname === "/admin/bi/leaks") return biLeaksPage(client, orgId, url);
  if (url.pathname === "/admin/bi/catalog-quality") return biCatalogQualityPage(client, orgId, url);
  if (url.pathname === "/admin/bi/supplier-risk") return biSupplierRiskPage(client, orgId, url);
  // --- BI Wave 2 (Wave 0065) ---
  if (url.pathname === "/admin/bi/health") return healthScoreboardPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/bi/evaluations") return evaluationReportPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/bi/lifecycle") return lifecyclePage(client, orgId, url);
  if (url.pathname === "/admin/bi/returns-prevention") return returnsPreventionPage(client, orgId, url);
  if (url.pathname === "/admin/bi/sentiment") return sentimentPage(client, orgId, url);
  const biSentimentProductMatch = /^\/admin\/bi\/sentiment\/product\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (biSentimentProductMatch) return sentimentProductPage(client, orgId, biSentimentProductMatch[1], url);
  if (url.pathname === "/admin/bi/incubator") return incubatorBoardPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/bi/trends") return trendsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/bi/market-expansion") return marketExpansionPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/bi/price-experiments") return priceExperimentsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/bi/portfolio") return portfolioPage(client, orgId, url, { memberId });
  // --- Wave 0066: reliability pages ---
  if (url.pathname === "/admin/reliability/slos") return sloPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/alert-routes") return alertRoutesPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/dr") return drPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/dlq") return dlqPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/cdn") return cdnPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/rate-limits") return rateLimitPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/search") return searchAnalyticsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/mfa") return mfaPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/dsar") return dsarPage(client, orgId, url, { memberId });
  const relDsarExportMatch = /^\/admin\/reliability\/dsar\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/export$/.exec(url.pathname);
  if (relDsarExportMatch) return dsarExportRoute(client, orgId, { dsarId: relDsarExportMatch[1], memberId });
  if (url.pathname === "/admin/reliability/consent") return consentPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/retention") return privacyRetentionPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/reliability/a11y") return a11yPage(client, orgId, url, { memberId });
  // --- CX reliability (Wave 0062) ---
  if (url.pathname === "/admin/cx/returns") return returnsQueuePage(client, orgId, url);
  if (url.pathname === "/admin/cx/returns/reasons") return returnReasonsPage(client, orgId, url);
  const cxReturnDetailMatch = /^\/admin\/cx\/returns\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (cxReturnDetailMatch) return returnDetailPage(client, orgId, cxReturnDetailMatch[1], url);
  if (url.pathname === "/admin/cx/disputes") return disputesQueuePage(client, orgId, url);
  const cxDisputeDetailMatch = /^\/admin\/cx\/disputes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (cxDisputeDetailMatch) return disputeDetailPage(client, orgId, cxDisputeDetailMatch[1], url);
  if (url.pathname === "/admin/cx/fraud") return fraudQueuePage(client, orgId, url);
  const cxFraudDetailMatch = /^\/admin\/cx\/fraud\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (cxFraudDetailMatch) return fraudReviewDetailPage(client, orgId, cxFraudDetailMatch[1], url);
  if (url.pathname === "/admin/cx/promises") return promisesPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/accuracy") return promiseAccuracyPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/duty") return dutyRatesPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/dunning") return dunningPage(client, orgId, url, { memberId });
  // --- CX experience (Wave 0063) ---
  if (url.pathname === "/admin/cx/loyalty") return loyaltyPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/visual-search") return visualSearchPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/retention") return retentionPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/sizing") return sizingReportPage(client, orgId, url, { memberId });
  const cxSizeProductMatch = /^\/admin\/cx\/sizing\/product\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (cxSizeProductMatch) return sizeProductPage(client, orgId, cxSizeProductMatch[1], url, { memberId });
  if (url.pathname === "/admin/cx/size-exchanges") return sizeExchangesPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/creators") return creatorsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/cx/protocols") return protocolsPage(client, orgId, url, { memberId });
  // --- Wave 0067 (Builder B): curated boxes / live commerce / distributors / PIM verticals ---
  if (url.pathname === "/admin/boxes") return boxesPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/live/events") return liveEventsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/partners/distributors") return distributorsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/pim/verticals") return verticalsPage(client, orgId, url, { memberId });
  // Wave 0067 (Builder D): §63 closure status + substitute proposals.
  if (url.pathname === "/admin/acceptance") return acceptancePage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/substitutes") return substitutesPage(client, orgId, url, { memberId });
  // --- Wave 0067 (Builder A): B2B2C + preorder/backorder + digital ---
  if (url.pathname === "/admin/b2b2c/channels") return b2b2cChannelsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/b2b2c/orders") return b2b2cOrdersPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/preorders") return preordersPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/digital/deliveries") return digitalDeliveriesPage(client, orgId, url, { memberId });
  // --- Wave 0067 (Builder C): B2B depth + EDI + marketplace connectors ---
  if (url.pathname === "/admin/b2b/branches") return branchesPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/b2b/proforma") return proformaPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/b2b/contracts") return contractsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/b2b/collections") return collectionsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/b2b/edi") return ediPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/marketplace/connectors") return connectorsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/scheduler") return schedulerPage(client, orgId);
  // Wave 0069: AI Brain.
  if (url.pathname === "/admin/ai-brain") return aiBrainPage(client, orgId, {});
  // Wave 0071: owner single-chat UI.
  if (url.pathname === "/admin/chat") return chatPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/notifications") return notificationsPage(client, orgId, url);
  // Wave 0072: WhatsApp admin.
  if (url.pathname === "/admin/whatsapp") return whatsappPage(client, orgId, url);
  // Wave 0074: Shipment tracking + NDR admin.
  if (url.pathname === "/admin/shipments") return shipmentsPage(client, orgId, url, { memberId });
  if (url.pathname === "/admin/shipments/ndr") return ndrQueuePage(client, orgId, url, { memberId });
  // Wave 0075: Telegram bot + channel monitoring admin.
  if (url.pathname === "/admin/telegram") return telegramPage(client, orgId, url);
  if (url.pathname === "/admin/roles") return rolesPage(client, orgId);
  const campaignDetailMatch = /^\/admin\/ads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (campaignDetailMatch) return campaignDetailPage(client, orgId, campaignDetailMatch[1]);
  const recommendationDetailMatch = /^\/admin\/ad-recommendations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (recommendationDetailMatch) return recommendationDetailPage(client, orgId, recommendationDetailMatch[1]);
  if (url.pathname === "/admin/payments") return paymentsPage(client, orgId);
  if (url.pathname === "/admin/refunds") return refundsPage(client, orgId);
  if (url.pathname === "/admin/settlements") return settlementsPage(client, orgId);
  if (url.pathname === "/admin/suppliers") return suppliersPage(client, orgId);
  // Wave 0073 (Builder B): No-API supplier fallback kit.
  if (url.pathname === "/admin/suppliers/fallbacks") return fallbacksHubPage(client, orgId, url, { memberId });
  const fallbackExportMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks\/orders\.csv$/.exec(url.pathname);
  if (fallbackExportMatch) return fallbackOrdersExportRoute(client, orgId, fallbackExportMatch[1], { memberId });
  const fallbackDetailMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/fallbacks$/.exec(url.pathname);
  if (fallbackDetailMatch) return fallbackDetailPage(client, orgId, fallbackDetailMatch[1], url, { memberId });
  if (url.pathname === "/admin/analytics") return analyticsPage(client, orgId, url);
  if (url.pathname === "/admin/analytics/funnel") return analyticsFunnelPage(client, orgId, url);
  if (url.pathname === "/admin/analytics/products") return analyticsProductsPage(client, orgId, url);
  if (url.pathname === "/admin/analytics/finance") return analyticsFinancePage(client, orgId, url);
  if (url.pathname === "/admin/analytics/cohorts") return analyticsCohortsPage(client, orgId, url);
  if (url.pathname === "/admin/analytics/quality") return analyticsQualityPage(client, orgId, url);
  if (url.pathname === "/admin/analytics/custom") return analyticsCustomPage(client, orgId, url);
  const customDetailMatch = /^\/admin\/analytics\/custom\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (customDetailMatch) return analyticsCustomDetailPage(client, orgId, url, customDetailMatch[1]);
  if (url.pathname === "/admin/analytics/ai") return analyticsAiPage(client, orgId, url);
  if (url.pathname === "/admin/analytics/export") return exportDownloadRoute(client, orgId, url);
  if (url.pathname === "/admin/ai") return aiCommandCenterPage(client, orgId);
  if (url.pathname === "/admin/ai/policies") return aiPoliciesPage(client, orgId, url, null, url.searchParams.get("saved") === "1");
  const aiSectionMatch = /^\/admin\/ai\/([a-z-]+)$/.exec(url.pathname);
  if (aiSectionMatch) return aiSectionPage(client, orgId, url, aiSectionMatch[1]);
  const aiExperimentMatch = /^\/admin\/ai\/experiments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiExperimentMatch) return aiExperimentDetailPage(client, orgId, aiExperimentMatch[1]);
  const aiWorkflowMatch = /^\/admin\/ai\/workflows\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiWorkflowMatch) return aiWorkflowDetailPage(client, orgId, aiWorkflowMatch[1]);
  const aiLaunchMatch = /^\/admin\/ai\/launches\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiLaunchMatch) return aiLaunchDetailPage(client, orgId, aiLaunchMatch[1]);
  const aiSimulationMatch = /^\/admin\/ai\/simulations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiSimulationMatch) return aiSimulationDetailPage(client, orgId, aiSimulationMatch[1]);
  const aiOppMatch = /^\/admin\/ai\/opportunities\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiOppMatch) return aiOpportunityPage(client, orgId, aiOppMatch[1]);
  const aiPlanMatch = /^\/admin\/ai\/plans\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiPlanMatch) return aiPlanPage(client, orgId, aiPlanMatch[1]);
  const aiApprovalMatch = /^\/admin\/ai\/approvals\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiApprovalMatch) return aiApprovalPage(client, orgId, aiApprovalMatch[1]);
  const aiAlertMatch = /^\/admin\/ai\/alerts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (aiAlertMatch) return aiAlertPage(client, orgId, aiAlertMatch[1]);
  const analyticsOrderMatch = /^\/admin\/analytics\/orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (analyticsOrderMatch) return analyticsOrderPage(client, orgId, analyticsOrderMatch[1]);
  const supplierMatch = /^\/admin\/suppliers\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (supplierMatch) return supplierDetailPage(client, orgId, supplierMatch[1]);
  const settlementMatch = /^\/admin\/settlements\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (settlementMatch) return settlementDetailPage(client, orgId, settlementMatch[1]);
  const orderInvoiceMatch = /^\/admin\/orders\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/invoice$/.exec(url.pathname);
  if (orderInvoiceMatch) return adminInvoicePage(client, orgId, orderInvoiceMatch[1]);
  if (url.pathname === "/admin/customers") return customersPage(client, orgId, url);
  if (url.pathname === "/admin/promotions") return promotionsPage(client, orgId, url);
  if (url.pathname === "/admin/theme") return themePage(client, orgId, memberId, url, null, traceId);
  if (url.pathname === "/admin/posts") return postsPage(client, orgId, url);
  if (url.pathname === "/admin/posts/new") {
    const orgName = await getOrgName(client, orgId);
    const stores = await getStores(client);
    if (stores.length === 0) {
      return { status: 200, html: renderAdminPage({ orgName, title: "New post", body: "<p>No store yet — create one first.</p>" }) };
    }
    return newPostForm({ orgName, stores, storeId: url.searchParams.get("store") || stores[0].id });
  }
  if (url.pathname === "/admin/reviews") return reviewsPage(client, orgId, url);
  if (url.pathname === "/admin/imports") return importsPage(client, orgId, url);
  if (url.pathname === "/admin/imports/new") return importUploadPage(client, orgId);
  if (url.pathname === "/admin/imports/templates") return importTemplateRoute(url);
  if (url.pathname === "/admin/exports/catalog") return catalogExportRoute(client, orgId, url);
  const importDetailMatch = /^\/admin\/imports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (importDetailMatch) return importDetailPage(client, orgId, importDetailMatch[1]);
  const importErrorsMatch = /^\/admin\/imports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/errors.xlsx$/.exec(url.pathname);
  if (importErrorsMatch) return importErrorsRoute(client, orgId, importErrorsMatch[1]);
  const orgName = await getOrgName(client, orgId);
  return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This admin page does not exist.</p>" }) };
}
