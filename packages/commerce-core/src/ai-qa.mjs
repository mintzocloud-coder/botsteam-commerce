// @botsteam-commerce/commerce-core — Enterprise P0, module 3:
// Autonomous QA & Recovery.
//
// The system probes itself: checkout flow, PSP connectivity,
// supplier sync freshness, webhook inbox, settlement import, AI job
// failures, stuck payments (extends P3-06). A probe failure opens
// an incident with severity and a diagnosis (which layer failed,
// with the evidence), and a safe recovery: idempotent retry,
// failover to a verified fallback, or a clean rollback — never a
// blind retry of a money call. Recovery actions are recorded and
// audited; anything money-moving (capturing or releasing held funds)
// needs a bounded-autonomy policy — no policy or observe-only
// refuses it. A recovery succeeds only when the probe passes on
// re-run, except escalation, whose outcome is the alert itself.
//
// Probes never throw: a probe that errors records a failure with
// the error as its diagnosis. Probes never move money and never
// create orders — the checkout probe checks the prerequisites and
// the pure pricing path, nothing more.

import { walkMachine, getActivePolicy, createAlert } from "./ai-manager.mjs";
import { findStuckPayments, recoverPayment } from "./payment-recovery.mjs";
import { createTestProvider } from "../../psp/src/test-provider.mjs";
import { applyRateBps } from "./pricing.mjs";

export const PROBES = [
  "checkout_flow",
  "psp_connectivity",
  "supplier_sync",
  "webhook_inbox",
  "settlement_import",
  "ai_jobs",
  "stuck_payments",
];

export const PROBE_SEVERITY = {
  checkout_flow: "critical",
  psp_connectivity: "high",
  supplier_sync: "medium",
  webhook_inbox: "high",
  settlement_import: "medium",
  ai_jobs: "low",
  stuck_payments: "high",
};

export const INCIDENT_STATUSES = ["open", "investigating", "recovering", "resolved", "failed", "ignored"];
export const RECOVERY_ACTIONS = ["retry", "failover", "rollback", "escalate"];

function qaError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// --- Probes (each returns { pass, evidence, title }) ---

async function probeCheckoutFlow(client, orgId, storeId) {
  const { rows: [store] } = await client.query(
    storeId
      ? "SELECT id, slug, default_country FROM stores WHERE id = $1 AND status = 'active'"
      : "SELECT id, slug, default_country FROM stores WHERE status = 'active' ORDER BY created_at LIMIT 1",
    storeId ? [storeId] : [],
  );
  if (!store) return { pass: false, title: "no active store", evidence: { reason: "no active store — checkout has nowhere to sell from" } };
  const { rows: [variant] } = await client.query(
    `SELECT v.id, v.sku, v.price_minor FROM product_variants v
     JOIN products p ON p.id = v.product_id
     WHERE p.store_id = $1 AND v.status = 'active' AND p.status = 'active'
     ORDER BY v.created_at LIMIT 1`,
    [store.id],
  );
  if (!variant) return { pass: false, title: "no active variant with a price", evidence: { storeId: store.id, reason: "no active variant with a price in this store" } };
  const { rows: [rule] } = await client.query(
    "SELECT rate_minor FROM shipping_rules WHERE store_id = $1 AND country = $2",
    [store.id, store.default_country],
  );
  if (!rule) return { pass: false, title: "no shipping rule for the store country", evidence: { storeId: store.id, variantId: variant.id, reason: `no shipping rule for ${store.default_country} — checkout cannot price freight` } };
  // The pure pricing path, exercised on the real variant price.
  const taxCheck = applyRateBps(variant.price_minor, 1000);
  return {
    pass: true,
    title: "checkout prerequisites present",
    evidence: { storeId: store.id, variantId: variant.id, sku: variant.sku, priceMinor: variant.price_minor, shippingRateMinor: rule.rate_minor, taxCheckMinor: taxCheck },
  };
}

async function probePspConnectivity(client, orgId) {
  const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    return { pass: false, title: "PSP not configured", evidence: { reason: "PSP_TEST_WEBHOOK_SECRET is not set — no provider can be constructed" } };
  }
  const provider = createTestProvider({ webhookSecret: secret });
  const to = new Date();
  const from = new Date(Date.now() - 86400e3);
  const settlements = await provider.listSettlements(client, { from: from.toISOString(), to: to.toISOString() });
  return { pass: true, title: "PSP adapter answers", evidence: { provider: "test", settlements: settlements.length } };
}

async function probeSupplierSync(client, orgId) {
  const { rows: [row] } = await client.query(
    `SELECT MAX(last_synced_at) AS freshest, COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE last_synced_at IS NULL OR last_synced_at < now() - interval '24 hours')::int AS stale,
            (SELECT variant_id FROM inventory_records ORDER BY last_synced_at ASC NULLS FIRST LIMIT 1) AS stalest_variant_id
     FROM inventory_records`,
  );
  if (row.total === 0) return { pass: false, title: "no supplier sync data", evidence: { reason: "no inventory records — nothing has ever synced" } };
  if (row.stale > 0) {
    return { pass: false, title: "supplier sync is stale", evidence: { freshestSyncAt: row.freshest, staleCount: row.stale, totalCount: row.total, stalestVariantId: row.stalest_variant_id } };
  }
  return { pass: true, title: "supplier sync is fresh", evidence: { freshestSyncAt: row.freshest, totalCount: row.total } };
}

async function probeWebhookInbox(client, orgId) {
  const { rows: [events] } = await client.query(
    `SELECT COUNT(*)::int AS n, MIN(received_at) AS oldest FROM payment_events
     WHERE applied = false AND received_at < now() - interval '1 hour'`,
  );
  const { rows: [outbox] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM outbox_messages
     WHERE status = 'pending' AND created_at < now() - interval '1 hour'`,
  );
  if (events.n > 0 || outbox.n > 0) {
    return {
      pass: false,
      title: "webhook inbox has unapplied work",
      evidence: { unappliedEvents: events.n, oldestUnappliedAt: events.oldest, staleOutboxPending: outbox.n },
    };
  }
  return { pass: true, title: "webhook inbox is clear", evidence: { unappliedEvents: 0, staleOutboxPending: 0 } };
}

async function probeSettlementImport(client, orgId) {
  const { rows: [latest] } = await client.query(
    "SELECT id, batch_id, status, created_at FROM settlement_batches ORDER BY created_at DESC LIMIT 1",
  );
  if (!latest) return { pass: false, title: "no settlement import yet", evidence: { reason: "no settlement batch has ever been imported" } };
  const { rows: variance } = await client.query("SELECT id, batch_id FROM settlement_batches WHERE status = 'variance' ORDER BY created_at DESC LIMIT 10");
  if (variance.length > 0) {
    return { pass: false, title: "settlement variance is unresolved", evidence: { latestBatchId: latest.batch_id, varianceBatchIds: variance.map((v) => v.batch_id) } };
  }
  if (new Date(latest.created_at) < new Date(Date.now() - 7 * 86400e3)) {
    return { pass: false, title: "settlement import is stale", evidence: { latestBatchId: latest.batch_id, latestBatchAt: latest.created_at } };
  }
  return { pass: true, title: "settlements are current", evidence: { latestBatchId: latest.batch_id, latestBatchAt: latest.created_at } };
}

async function probeAiJobs(client, orgId) {
  const { rows } = await client.query(
    "SELECT id, kind FROM ai_jobs WHERE status = 'failed' AND updated_at >= now() - interval '24 hours' ORDER BY updated_at DESC LIMIT 20",
  );
  if (rows.length > 0) {
    return { pass: false, title: "AI jobs failed in the last 24h", evidence: { failedCount: rows.length, jobIds: rows.map((r) => r.id), kinds: [...new Set(rows.map((r) => r.kind))] } };
  }
  return { pass: true, title: "no failed AI jobs", evidence: { failedCount: 0 } };
}

async function probeStuckPayments(client, orgId) {
  const stuck = await findStuckPayments(client, orgId);
  const counts = {
    failed: stuck.failed.length,
    authorizedOnly: stuck.authorizedOnly.length,
    capturedUnconfirmed: stuck.capturedUnconfirmed.length,
    mismatched: stuck.mismatched.length,
    staleQuotes: stuck.staleQuotes.length,
  };
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const orderNumbers = [
    ...stuck.failed, ...stuck.authorizedOnly, ...stuck.capturedUnconfirmed, ...stuck.mismatched,
  ].slice(0, 20).map((e) => e.orderNumber);
  if (total > 0) {
    return { pass: false, title: "stuck payments need attention", evidence: { ...counts, total, orderNumbers } };
  }
  return { pass: true, title: "no stuck payments", evidence: { ...counts, total: 0 } };
}

const PROBE_FNS = {
  checkout_flow: probeCheckoutFlow,
  psp_connectivity: probePspConnectivity,
  supplier_sync: probeSupplierSync,
  webhook_inbox: probeWebhookInbox,
  settlement_import: probeSettlementImport,
  ai_jobs: probeAiJobs,
  stuck_payments: probeStuckPayments,
};

// --- Incidents ---

export async function openIncident(client, orgId, { probe, severity, title, diagnosis, storeId = null }) {
  const { rows: [existing] } = await client.query(
    `SELECT * FROM ai_incidents WHERE org_id = $1 AND probe = $2 AND status IN ('open', 'investigating', 'recovering', 'failed') ORDER BY created_at DESC LIMIT 1`,
    [orgId, probe],
  );
  if (existing) return existing;
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_incidents (org_id, store_id, probe, severity, title, diagnosis)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
    [orgId, storeId, probe, severity, title, JSON.stringify(diagnosis)],
  );
  return row;
}

export async function getIncident(client, orgId, id) {
  const { rows: [row] } = await client.query("SELECT * FROM ai_incidents WHERE id = $1", [id]);
  if (!row) throw qaError("incident_not_found", "no such incident");
  void orgId;
  return row;
}

export async function listIncidents(client, orgId, { status = null, probe = null, limit = 20 } = {}) {
  const conditions = [];
  const params = [];
  if (status) {
    if (!INCIDENT_STATUSES.includes(status)) throw qaError("invalid_status", `status must be one of ${INCIDENT_STATUSES.join(", ")}`);
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  if (probe) {
    if (!PROBES.includes(probe)) throw qaError("invalid_probe", `probe must be one of ${PROBES.join(", ")}`);
    params.push(probe);
    conditions.push(`probe = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM ai_incidents ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows;
}

export async function transitionIncident(client, orgId, id, to) {
  const incident = await getIncident(client, orgId, id);
  void incident;
  return walkMachine(client, "ai_incidents", "ai_incidents", id, to);
}

export async function listProbes(client, orgId, { probe = null, limit = 20 } = {}) {
  const params = [];
  let where = "";
  if (probe) {
    if (!PROBES.includes(probe)) throw qaError("invalid_probe", `probe must be one of ${PROBES.join(", ")}`);
    params.push(probe);
    where = `WHERE probe = $1`;
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM ai_probes ${where} ORDER BY checked_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows;
}

// --- Probing ---

export async function runProbe(client, orgId, probe, { storeId = null } = {}) {
  if (!PROBES.includes(probe)) throw qaError("invalid_probe", `probe must be one of ${PROBES.join(", ")}`);
  let result;
  try {
    result = await PROBE_FNS[probe](client, orgId, storeId);
  } catch (err) {
    result = { pass: false, title: "probe errored", evidence: { error: err.message } };
  }
  let incidentId = null;
  if (!result.pass) {
    const incident = await openIncident(client, orgId, {
      probe,
      severity: PROBE_SEVERITY[probe],
      title: `${probe}: ${result.title}`,
      diagnosis: result.evidence,
      storeId,
    });
    incidentId = incident.id;
  }
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_probes (org_id, store_id, probe, status, details, incident_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
    [orgId, storeId, probe, result.pass ? "pass" : "fail", JSON.stringify(result.evidence), incidentId],
  );
  return { probe, status: result.pass ? "pass" : "fail", evidence: result.evidence, incidentId, probeRow: row };
}

export async function runAllProbes(client, orgId, { storeId = null } = {}) {
  const results = [];
  for (const probe of PROBES) {
    results.push(await runProbe(client, orgId, probe, { storeId }));
  }
  return results;
}

// --- Recovery ---

export async function getRecovery(client, orgId, id) {
  const { rows: [row] } = await client.query("SELECT * FROM ai_recoveries WHERE id = $1", [id]);
  if (!row) throw qaError("recovery_not_found", "no such recovery");
  void orgId;
  return row;
}

export async function listRecoveries(client, orgId, { incidentId = null, limit = 20 } = {}) {
  const params = [];
  let where = "";
  if (incidentId) {
    params.push(incidentId);
    where = "WHERE incident_id = $1";
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT * FROM ai_recoveries ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  void orgId;
  return rows;
}

// Money-moving recoveries (capturing or releasing held funds) need
// a bounded-autonomy policy. Confirming an already-captured payment
// and cancelling an unpaid stale order move no money.
async function assertMoneyAuthority(client, orgId) {
  const policy = await getActivePolicy(client, orgId);
  if (!policy || policy.authorityMode !== "bounded_autonomy") {
    throw qaError("recovery_needs_approval", "capturing or releasing held funds needs a bounded-autonomy policy — the owner must approve");
  }
}

async function recoverStuckPayments(client, orgId, incident) {
  const stuck = await findStuckPayments(client, orgId);
  const needsMoney = stuck.authorizedOnly.length > 0;
  if (needsMoney) await assertMoneyAuthority(client, orgId);
  const secret = process.env.PSP_TEST_WEBHOOK_SECRET;
  const provider = needsMoney && secret ? createTestProvider({ webhookSecret: secret }) : null;
  if (needsMoney && !provider) throw qaError("recovery_blocked", "the payment provider is not configured (PSP_TEST_WEBHOOK_SECRET is not set) — capture needs it");
  const handled = { captured: 0, confirmed: 0, cancelledStale: 0, retryReady: 0, skippedManual: stuck.mismatched.length };
  for (const entry of stuck.authorizedOnly) {
    await recoverPayment(client, orgId, provider, { providerIntentId: entry.providerIntentId, action: "capture" });
    handled.captured += 1;
  }
  for (const entry of stuck.capturedUnconfirmed) {
    await recoverPayment(client, orgId, null, { providerIntentId: entry.providerIntentId, action: "confirm" });
    handled.confirmed += 1;
  }
  for (const entry of stuck.staleQuotes) {
    await recoverPayment(client, orgId, null, { orderId: entry.orderId, action: "cancel-stale-order" });
    handled.cancelledStale += 1;
  }
  for (const entry of stuck.failed) {
    await recoverPayment(client, orgId, null, { providerIntentId: entry.providerIntentId, action: "retry" });
    handled.retryReady += 1;
  }
  // Success is judged by the probe, not by the count of actions.
  const probe = await runProbe(client, orgId, "stuck_payments", {});
  return { handled, probePasses: probe.status === "pass", remaining: probe.evidence };
}

async function findVerifiedFallbackSupplier(client, orgId, variantId) {
  const { rows } = await client.query(
    `SELECT s.id AS supplier_id, s.name AS supplier_name, sp.id AS supplier_product_id
     FROM supplier_offers so
     JOIN supplier_products sp ON sp.id = so.supplier_product_id
     JOIN suppliers s ON s.id = sp.supplier_id
     JOIN supplier_capabilities sc ON sc.supplier_id = s.id AND sc.capability = 'create_order' AND sc.status IN ('verified_sandbox', 'verified_live')
     WHERE so.variant_id = $1 AND so.is_primary = false
     ORDER BY so.cost_minor ASC NULLS LAST LIMIT 1`,
    [variantId],
  );
  return rows[0] ?? null;
}

// Attempt one recovery on an incident. The recovery row records the
// attempt; the incident moves with the outcome.
export async function attemptRecovery(client, orgId, incidentId, { action }) {
  if (!RECOVERY_ACTIONS.includes(action)) throw qaError("invalid_recovery_action", `action must be one of ${RECOVERY_ACTIONS.join(", ")}`);
  let incident = await getIncident(client, orgId, incidentId);
  if (incident.status === "resolved" || incident.status === "ignored") {
    throw qaError("incident_not_recoverable", `a ${incident.status} incident cannot be recovered`);
  }
  // walkMachine returns { from, to }, not the row — track status here.
  let status = incident.status;
  if (status === "failed") {
    await transitionIncident(client, orgId, incidentId, "investigating");
    status = "investigating";
  }
  if (status === "open") {
    await transitionIncident(client, orgId, incidentId, "investigating");
    status = "investigating";
  }
  if (status === "investigating") {
    await transitionIncident(client, orgId, incidentId, "recovering");
    status = "recovering";
  }
  void status;
  const { rows: [recovery] } = await client.query(
    `INSERT INTO ai_recoveries (org_id, incident_id, action) VALUES ($1, $2, $3) RETURNING *`,
    [orgId, incidentId, action],
  );
  await walkMachine(client, "ai_recoveries", "ai_recoveries", recovery.id, "running");
  let result;
  let succeeded = false;
  try {
    if (action === "escalate") {
      await createAlert(client, orgId, {
        trigger: `incident:${incident.id}`,
        severity: incident.severity,
        message: `Incident ${incident.probe}: ${incident.title} — needs a person.`,
      });
      result = { escalated: true, alertTrigger: `incident:${incident.id}` };
      succeeded = true;
    } else if (incident.probe === "stuck_payments" && action === "retry") {
      result = await recoverStuckPayments(client, orgId, incident);
      succeeded = result.probePasses;
    } else if ((incident.probe === "checkout_flow" || incident.probe === "psp_connectivity" || incident.probe === "webhook_inbox") && action === "retry") {
      const probe = incident.probe === "webhook_inbox"
        ? await (async () => {
            const { rows } = await client.query("SELECT id FROM claim_outbox_messages(10)");
            const probeResult = await runProbe(client, orgId, "webhook_inbox", {});
            return { ...probeResult, claimedOutbox: rows.length };
          })()
        : await runProbe(client, orgId, incident.probe, { storeId: incident.store_id });
      result = { probePasses: probe.status === "pass", evidence: probe.evidence, ...(probe.claimedOutbox !== undefined ? { claimedOutbox: probe.claimedOutbox } : {}) };
      succeeded = probe.status === "pass";
    } else if (incident.probe === "supplier_sync" && action === "failover") {
      const variantId = incident.diagnosis?.stalestVariantId ?? null;
      const fallback = variantId ? await findVerifiedFallbackSupplier(client, orgId, variantId) : null;
      if (!fallback) throw qaError("recovery_no_fallback", "no verified fallback supplier exists for the stale variant — failover needs one");
      result = { fallbackSupplierId: fallback.supplier_id, fallbackSupplierName: fallback.supplier_name, reason: "failover needs the owner's yes — the primary offer was not changed" };
      succeeded = false;
    } else {
      const reasons = {
        retry: "this probe has no safe retry — escalate instead",
        failover: "no verified fallback exists for this probe — escalate instead",
        rollback: "this probe has no rollback — escalate instead",
      };
      throw qaError("recovery_not_supported", reasons[action]);
    }
  } catch (err) {
    result = { error: err.message, code: err.code ?? "recovery_failed" };
    succeeded = false;
  }
  await client.query("UPDATE ai_recoveries SET result = $2::jsonb WHERE id = $1", [recovery.id, JSON.stringify(result)]);
  await walkMachine(client, "ai_recoveries", "ai_recoveries", recovery.id, succeeded ? "succeeded" : "failed");
  if (succeeded && action !== "escalate") {
    await transitionIncident(client, orgId, incidentId, "resolved");
  } else if (succeeded && action === "escalate") {
    await transitionIncident(client, orgId, incidentId, "investigating");
  } else {
    await transitionIncident(client, orgId, incidentId, "failed");
  }
  return getRecovery(client, orgId, recovery.id);
}
