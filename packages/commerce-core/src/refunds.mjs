// @botsteam-commerce/commerce-core — P3-07 full/partial refund and chargeback model.
//
// Definition of done (master plan): "Ledger reversals, PSP test-mode
// proof".
//
// A refund is final money out: the PSP refund succeeds, the ledger
// gets its reversal, the order walks to refunded / partially_refunded,
// and an `order.refunded` outbox message tells the supplier side to
// stop fulfilment (the P4 signal). The DB ceiling trigger
// (check_refund_ceiling, P1-04) backstops the app check: cumulative
// refunds can never exceed the order total.
//
// A chargeback is bank-initiated, never ours: the money is taken when
// it opens (ledger reversal then), and only the resolution decides
// whether it stays gone (lost / accepted — the order then walks like
// a refund) or comes back (won — a counter-reversal, the order never
// moved). An opened chargeback NEVER moves the order status: there is
// no refunded -> paid edge to walk back if the dispute is won.
// A chargeback's amount counts against the same refund ceiling as
// refunds (the bank cannot take more than was paid); the bank's fee
// is separate — it is an expense, not part of the order total.
//
// The ledger reversal is a balanced journal in the order currency
// (reporting currency = order currency, so no FX fields — P1-06):
// a refund / chargeback-open posts debit `refunds` (a revenue account —
// a debit to revenue reduces it, which is exactly what a refund is)
// + debit `chargeback-fees` (expense, fee only) + credit `cash`.
// A won chargeback posts the exact counter-journal. Accounts are
// system accounts, created on first use per org + currency.

function refundError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const REFUNDABLE_ORDER_STATUSES = ["paid", "processing", "fulfilled", "delivered", "partially_refunded"];

import { recordEventSafe } from "./funnel.mjs";

async function audit(client, orgId, entityType, entityId, action, details, actorRef) {
  const traceId = await client.query("SELECT current_setting('app.trace_id', true) AS t");
  await client.query(
    `INSERT INTO audit_events (org_id, actor_type, actor_ref, entity_type, entity_id, action, details, trace_id)
     VALUES ($1, 'system', $2, $3, $4, $5, $6::jsonb, $7)`,
    [orgId, actorRef ?? null, entityType, entityId, action, JSON.stringify(details), traceId.rows[0].t || null],
  );
}

async function getOrCreateAccount(client, orgId, code, name, accountType, currency) {
  const { rows: [existing] } = await client.query(
    "SELECT id FROM ledger_accounts WHERE org_id = $1 AND code = $2",
    [orgId, code],
  );
  if (existing) return existing.id;
  const { rows: [created] } = await client.query(
    "INSERT INTO ledger_accounts (org_id, code, name, account_type, currency, is_system) VALUES ($1, $2, $3, $4, $5, true) RETURNING id",
    [orgId, code, name, accountType, currency],
  );
  return created.id;
}

// Post a balanced journal (debits == credits per currency, checked
// here AND by the DB's deferrable balance trigger at COMMIT).
async function postJournal(client, orgId, { memo, referenceType, referenceId, currency, entries }) {
  const debit = entries.filter((e) => e.entryType === "debit").reduce((sum, e) => sum + e.amountMinor, 0);
  const credit = entries.filter((e) => e.entryType === "credit").reduce((sum, e) => sum + e.amountMinor, 0);
  if (debit !== credit || debit <= 0) {
    throw refundError("unbalanced_journal", `a ledger journal must balance (debit ${debit} vs credit ${credit} ${currency})`);
  }
  const { rows: [journal] } = await client.query(
    "INSERT INTO ledger_journals (org_id, reporting_currency, memo) VALUES ($1, $2, $3) RETURNING id",
    [orgId, currency, memo],
  );
  for (const entry of entries) {
    const accountId = await getOrCreateAccount(client, orgId, entry.accountCode, entry.accountName, entry.accountType, currency);
    await client.query(
      "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency, reference_type, reference_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [orgId, journal.id, accountId, entry.entryType, entry.amountMinor, currency, referenceType, referenceId],
    );
  }
  return journal.id;
}

// Money out RIGHT NOW on an order: succeeded refunds + chargebacks
// that are opened, lost or accepted. The bank has the money while a
// dispute is open, so a new refund cannot pay it out a second time
// (the ceiling). A won chargeback drops out of this sum — the money
// came back.
async function moneyOutNow(client, orderId) {
  const { rows: [row] } = await client.query(
    `SELECT (COALESCE((SELECT SUM(amount_minor) FROM refunds WHERE order_id = $1 AND status = 'succeeded'), 0)
           + COALESCE((SELECT SUM(amount_minor) FROM chargebacks WHERE order_id = $1 AND status IN ('opened', 'lost', 'accepted')), 0))::int AS out`,
    [orderId],
  );
  return row.out;
}

// Money gone FOR GOOD on an order: succeeded refunds + lost/accepted
// chargebacks. An opened chargeback is NOT final — if it is won the
// money comes back — so it never walks the order status.
async function moneyGoneForGood(client, orderId) {
  const { rows: [row] } = await client.query(
    `SELECT (COALESCE((SELECT SUM(amount_minor) FROM refunds WHERE order_id = $1 AND status = 'succeeded'), 0)
           + COALESCE((SELECT SUM(amount_minor) FROM chargebacks WHERE order_id = $1 AND status IN ('lost', 'accepted')), 0))::int AS gone`,
    [orderId],
  );
  return row.gone;
}

async function walkOrderStatus(client, orgId, order, gone) {
  const target = gone >= order.total_minor ? "refunded" : "partially_refunded";
  if (order.status !== target) {
    await client.query("UPDATE merchant_orders SET status = $1 WHERE id = $2", [target, order.id]);
  }
  return target;
}

async function enqueueRefundedOutbox(client, orgId, order, refundId, kind) {
  await client.query(
    `INSERT INTO outbox_messages (org_id, destination, event_type, payload, idempotency_key)
     VALUES ($1, 'supplier-fulfillment', 'order.refunded', $2::jsonb, $3)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
    [orgId, JSON.stringify({ order_id: order.id, order_number: order.order_number, refund_id: refundId, kind }), `order_refunded:${order.id}:${refundId}`],
  );
}

// The single refund path. The provider does the PSP refund (its
// refunds row + event); this function does the ledger reversal, the
// order walk, the supplier stop-signal and the audit — all in the
// caller's transaction, so a failure anywhere undoes everything.
export async function issueRefund(client, orgId, provider, { providerIntentId, amountMinor, reason, returnRequestId = null }) {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw refundError("invalid_refund_amount", "refund amount must be a positive integer in minor units");
  }
  const { rows: [intent] } = await client.query(
    "SELECT id, order_id, provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1 FOR UPDATE",
    [providerIntentId],
  );
  if (!intent) throw refundError("payment_not_found", "no such payment intent");
  const { rows: [order] } = await client.query(
    "SELECT id, checkout_id, order_number, status, total_minor, currency FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [intent.order_id],
  );
  if (!order) throw refundError("order_not_found", "no such order in this org");
  if (!REFUNDABLE_ORDER_STATUSES.includes(order.status)) {
    throw refundError("order_not_refundable", `only a paid order can be refunded (this one is ${order.status})`);
  }
  const out = await moneyOutNow(client, order.id);
  const remaining = order.total_minor - out;
  if (amountMinor > remaining) {
    throw refundError("refund_exceeds_total", `only ${remaining} ${order.currency} is left to refund on order ${order.order_number}`);
  }
  const refund = await provider.refundPayment(client, { providerIntentId, amountMinor, reason });
  await postJournal(client, orgId, {
    memo: `Refund ${refund.providerRefundId} for order ${order.order_number}`,
    referenceType: "refunds",
    referenceId: refund.refundId,
    currency: order.currency,
    entries: [
      { accountCode: "refunds", accountName: "Refunds", accountType: "revenue", entryType: "debit", amountMinor },
      { accountCode: "cash", accountName: "Cash", accountType: "asset", entryType: "credit", amountMinor },
    ],
  });
  const gone = await moneyGoneForGood(client, order.id);
  const target = await walkOrderStatus(client, orgId, order, gone);
  await enqueueRefundedOutbox(client, orgId, order, refund.refundId, "refund");
  await recordEventSafe(client, orgId, { type: "order_refunded", sourceEventId: `refund:${refund.refundId}`, occurredAt: new Date(), payload: { orderId: order.id, refundId: refund.refundId, amountMinor } });
  await audit(client, orgId, "merchant_orders", order.id, "order_refunded", {
    provider_intent_id: providerIntentId, provider_refund_id: refund.providerRefundId,
    amount_minor: amountMinor, currency: order.currency, reason, order_number: order.order_number,
    new_status: target, return_request_id: returnRequestId,
  }, providerIntentId);
  return { refund, order: { ...order, status: target } };
}

// Record a bank-initiated chargeback. The money is already gone from
// the PSP's perspective, so the reversal posts now; the order status
// does not move until the dispute is lost or accepted.
export async function recordChargeback(client, orgId, { providerIntentId, amountMinor, feeMinor = 0, reason, providerChargebackId }) {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw refundError("invalid_chargeback_amount", "chargeback amount must be a positive integer in minor units");
  }
  if (!Number.isInteger(feeMinor) || feeMinor < 0) {
    throw refundError("invalid_chargeback_fee", "chargeback fee must be a non-negative integer in minor units");
  }
  if (typeof providerChargebackId !== "string" || providerChargebackId.trim().length === 0) {
    throw refundError("invalid_chargeback_id", "a chargeback needs the provider's chargeback id");
  }
  const { rows: [intent] } = await client.query(
    "SELECT id, order_id, provider_intent_id, amount_minor, currency, status FROM payment_intents WHERE provider_intent_id = $1 FOR UPDATE",
    [providerIntentId],
  );
  if (!intent) throw refundError("payment_not_found", "no such payment intent");
  const { rows: [order] } = await client.query(
    "SELECT id, checkout_id, order_number, status, total_minor, currency FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [intent.order_id],
  );
  if (!order) throw refundError("order_not_found", "no such order in this org");
  if (!REFUNDABLE_ORDER_STATUSES.includes(order.status)) {
    throw refundError("order_not_chargeable", `only a paid order can be charged back (this one is ${order.status})`);
  }
  const out = await moneyOutNow(client, order.id);
  const remaining = order.total_minor - out;
  if (amountMinor > remaining) {
    throw refundError("chargeback_exceeds_total", `only ${remaining} ${order.currency} is left to charge back on order ${order.order_number}`);
  }
  // Check first: a redelivered webhook must not attempt the INSERT —
  // a failed statement aborts the whole Postgres transaction (25P02),
  // and the webhook still needs to record the event row. The UNIQUE
  // index stays as the backstop for a concurrent race.
  const { rows: [existing] } = await client.query(
    "SELECT id FROM chargebacks WHERE provider_chargeback_id = $1",
    [providerChargebackId],
  );
  if (existing) {
    throw refundError("chargeback_duplicate", "this provider chargeback was already recorded");
  }
  let chargeback;
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO chargebacks (org_id, order_id, payment_intent_id, amount_minor, fee_minor, currency, reason, provider_chargeback_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, status`,
      [orgId, order.id, intent.id, amountMinor, feeMinor, order.currency, reason, providerChargebackId],
    );
    chargeback = row;
  } catch (error) {
    if (error.code === "23505") {
      throw refundError("chargeback_duplicate", "this provider chargeback was already recorded");
    }
    throw error;
  }
  const entries = [
    { accountCode: "refunds", accountName: "Refunds", accountType: "revenue", entryType: "debit", amountMinor },
  ];
  if (feeMinor > 0) {
    entries.push({ accountCode: "chargeback-fees", accountName: "Chargeback Fees", accountType: "expense", entryType: "debit", amountMinor: feeMinor });
  }
  entries.push({ accountCode: "cash", accountName: "Cash", accountType: "asset", entryType: "credit", amountMinor: amountMinor + feeMinor });
  await postJournal(client, orgId, {
    memo: `Chargeback ${providerChargebackId} opened for order ${order.order_number}`,
    referenceType: "chargebacks",
    referenceId: chargeback.id,
    currency: order.currency,
    entries,
  });
  await audit(client, orgId, "merchant_orders", order.id, "chargeback_opened", {
    provider_intent_id: providerIntentId, provider_chargeback_id: providerChargebackId,
    amount_minor: amountMinor, fee_minor: feeMinor, currency: order.currency, reason, order_number: order.order_number,
  }, providerIntentId);
  await recordEventSafe(client, orgId, { type: "chargeback_opened", sourceEventId: `chargeback:${chargeback.id}`, occurredAt: new Date(), payload: { orderId: order.id, chargebackId: chargeback.id, amountMinor, feeMinor } });
  return { chargeback: { id: chargeback.id, status: chargeback.status, providerChargebackId, amountMinor, feeMinor, currency: order.currency } };
}

// Resolve an opened chargeback. Won: the money comes back (exact
// counter-reversal), the order never moved. Lost / accepted: the
// money stays gone — the order walks like a refund, and the supplier
// stop-signal goes out.
export async function resolveChargeback(client, orgId, { chargebackId, outcome }) {
  if (!["won", "lost", "accepted"].includes(outcome)) {
    throw refundError("invalid_chargeback_outcome", "a chargeback resolves as won, lost or accepted");
  }
  const { rows: [chargeback] } = await client.query(
    "SELECT id, order_id, payment_intent_id, amount_minor, fee_minor, currency, status, provider_chargeback_id FROM chargebacks WHERE id = $1 FOR UPDATE",
    [chargebackId],
  );
  if (!chargeback) throw refundError("chargeback_not_found", "no such chargeback");
  if (chargeback.status !== "opened") {
    throw refundError("chargeback_not_open", `only an opened chargeback can be resolved (this one is ${chargeback.status})`);
  }
  const { rows: [order] } = await client.query(
    "SELECT id, checkout_id, order_number, status, total_minor, currency FROM merchant_orders WHERE id = $1 FOR UPDATE",
    [chargeback.order_id],
  );
  const { rows: [intent] } = await client.query(
    "SELECT provider_intent_id FROM payment_intents WHERE id = $1",
    [chargeback.payment_intent_id],
  );
  await client.query("UPDATE chargebacks SET status = $1, updated_at = now() WHERE id = $2", [outcome, chargeback.id]);
  if (outcome === "won") {
    const entries = [
      { accountCode: "cash", accountName: "Cash", accountType: "asset", entryType: "debit", amountMinor: chargeback.amount_minor + chargeback.fee_minor },
      { accountCode: "refunds", accountName: "Refunds", accountType: "revenue", entryType: "credit", amountMinor: chargeback.amount_minor },
    ];
    if (chargeback.fee_minor > 0) {
      entries.push({ accountCode: "chargeback-fees", accountName: "Chargeback Fees", accountType: "expense", entryType: "credit", amountMinor: chargeback.fee_minor });
    }
    await postJournal(client, orgId, {
      memo: `Chargeback ${chargeback.provider_chargeback_id} won for order ${order.order_number} — money returned`,
      referenceType: "chargebacks",
      referenceId: chargeback.id,
      currency: chargeback.currency,
      entries,
    });
    await audit(client, orgId, "merchant_orders", order.id, "chargeback_won", {
      provider_chargeback_id: chargeback.provider_chargeback_id, amount_minor: chargeback.amount_minor,
      fee_minor: chargeback.fee_minor, currency: chargeback.currency, order_number: order.order_number,
    }, intent?.provider_intent_id ?? null);
    await recordEventSafe(client, orgId, { type: "chargeback_resolved", sourceEventId: `chargeback:${chargeback.id}:resolved`, occurredAt: new Date(), payload: { orderId: order.id, chargebackId: chargeback.id, outcome } });
    return { chargeback: { id: chargeback.id, status: "won" }, order: { ...order } };
  }
  const gone = await moneyGoneForGood(client, order.id);
  const target = await walkOrderStatus(client, orgId, order, gone);
  await enqueueRefundedOutbox(client, orgId, order, chargeback.id, "chargeback");
  await audit(client, orgId, "merchant_orders", order.id, outcome === "lost" ? "chargeback_lost" : "chargeback_accepted", {
    provider_chargeback_id: chargeback.provider_chargeback_id, amount_minor: chargeback.amount_minor,
    fee_minor: chargeback.fee_minor, currency: chargeback.currency, order_number: order.order_number, new_status: target,
  }, intent?.provider_intent_id ?? null);
  await recordEventSafe(client, orgId, { type: "chargeback_resolved", sourceEventId: `chargeback:${chargeback.id}:resolved`, occurredAt: new Date(), payload: { orderId: order.id, chargebackId: chargeback.id, outcome } });
  return { chargeback: { id: chargeback.id, status: outcome }, order: { ...order, status: target } };
}

export async function listRefunds(client, orgId) {
  const { rows: refunds } = await client.query(
    `SELECT r.id, r.amount_minor, r.currency, r.status, r.provider_refund_id, r.created_at,
            mo.order_number, mo.status AS order_status
       FROM refunds r JOIN merchant_orders mo ON mo.id = r.order_id
      ORDER BY r.created_at DESC LIMIT 100`,
  );
  const { rows: chargebacks } = await client.query(
    `SELECT cb.id, cb.amount_minor, cb.fee_minor, cb.currency, cb.status, cb.reason, cb.provider_chargeback_id, cb.created_at,
            mo.order_number, mo.status AS order_status
       FROM chargebacks cb JOIN merchant_orders mo ON mo.id = cb.order_id
      ORDER BY cb.created_at DESC LIMIT 100`,
  );
  return { refunds, chargebacks };
}
