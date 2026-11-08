// @botsteam-commerce/commerce-core — Wave 0062, CX reliability:
// Fraud Rules + Review Queue (Blueprint §50).
//
// Scoring NEVER auto-cancels an order and NEVER blocks a payment.
// A score at or above FRAUD_REVIEW_THRESHOLD opens a
// `cx_fraud_reviews` row with status 'flagged' — hold for owner
// review only. Confirming fraud (`reviewing -> confirmed_fraud`)
// records the owner's decision and has no automated consequence
// in this wave: no order is cancelled, no payment is touched, no
// customer is blocked. There is no third-party fraud vendor here;
// every rule is evaluated against real stored rows only.
//
// Rules (per org, seeded on first use, owner-tunable via
// setFraudRule):
//  * velocity_orders — more than maxOrders orders by the same
//    customer inside windowHours.
//  * billing_shipping_mismatch — CANNOT be evaluated: no billing
//    or shipping address is stored per order anywhere in the
//    schema (merchant_orders, checkout_sessions and
//    customer_addresses carry no per-order billing/shipping pair),
//    so this rule ALWAYS records `unknown` evidence and scores 0.
//    It is kept as a named rule so the gap stays visible instead
//    of silently dropping the check.
//  * high_value_first_order — the order total is at or above
//    thresholdMinor AND it is the customer's first order.
//  * repeated_failed_payments — at least maxFailures failed
//    payment intents for the same customer inside windowHours.
//  * disposable_email — the customer's email domain is on the
//    configured disposable-domain list.
//
// A rule that cannot be evaluated for lack of data (no customer
// linked to the order, no customer email) records evidence
// `{ unknown: "<reason>" }` and contributes 0 points — never a
// guess. Unknown entries are stored in the review's
// triggered_rules array with points 0 alongside the rules that
// actually fired, so the review row is a complete record of what
// was and was not known.
//
// Idempotency: at most one OPEN review (flagged / reviewing) per
// order. A second scoreOrder call returns the existing review
// instead of opening another.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT (the caller owns the transaction), errors are Error
// objects with a `.code` property. Money is integer minor units.

export const FRAUD_RULE_KEYS = [
  "velocity_orders",
  "billing_shipping_mismatch",
  "high_value_first_order",
  "repeated_failed_payments",
  "disposable_email",
];

// A score at or above this opens a review row. Deliberately
// documented and exported — the owner tunes it by tuning the
// rule weights, not by editing code.
export const FRAUD_REVIEW_THRESHOLD = 50;

export const DEFAULT_FRAUD_RULES = {
  velocity_orders: {
    enabled: true,
    weight: 30,
    config: { windowHours: 24, maxOrders: 5 },
  },
  billing_shipping_mismatch: {
    enabled: true,
    weight: 25,
    config: {},
  },
  high_value_first_order: {
    enabled: true,
    weight: 25,
    config: { thresholdMinor: 500000 },
  },
  repeated_failed_payments: {
    enabled: true,
    weight: 30,
    config: { windowHours: 24, maxFailures: 3 },
  },
  disposable_email: {
    enabled: true,
    weight: 15,
    config: {
      domains: ["mailinator.com", "guerrillamail.com", "temp-mail.org", "10minutemail.com"],
    },
  },
};

export const FRAUD_REVIEW_STATUSES = ["flagged", "reviewing", "cleared", "confirmed_fraud"];

function fraudError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeRule(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    ruleKey: row.rule_key,
    enabled: row.enabled,
    weight: Number(row.weight),
    config: row.config ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeReview(row) {
  if (!row) return row;
  return {
    id: row.id,
    orgId: row.org_id,
    storeId: row.store_id,
    orderId: row.order_id,
    score: Number(row.score),
    triggeredRules: row.triggered_rules ?? [],
    status: row.status,
    reviewedBy: row.reviewed_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Seeds the five rules on first use. Idempotent: the UNIQUE key
// (org_id, rule_key) makes a repeat call a no-op, and the stored
// rows (owner-tuned weights included) are returned, never reset.
export async function getOrSeedFraudRules(client, orgId) {
  for (const ruleKey of FRAUD_RULE_KEYS) {
    const def = DEFAULT_FRAUD_RULES[ruleKey];
    await client.query(
      `INSERT INTO cx_fraud_rules (org_id, rule_key, enabled, weight, config)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (org_id, rule_key) DO NOTHING`,
      [orgId, ruleKey, def.enabled, def.weight, JSON.stringify(def.config)],
    );
  }
  const { rows } = await client.query(
    "SELECT * FROM cx_fraud_rules WHERE org_id = $1 ORDER BY rule_key",
    [orgId],
  );
  return rows.map(normalizeRule);
}

export async function setFraudRule(client, orgId, ruleKey, { enabled, weight, config } = {}) {
  if (!FRAUD_RULE_KEYS.includes(ruleKey)) {
    throw fraudError("invalid_fraud_rule", `unknown fraud rule: ${ruleKey}`);
  }
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw fraudError("invalid_fraud_rule", "enabled must be a boolean");
  }
  if (weight !== undefined && (!Number.isInteger(weight) || weight < 0 || weight > 100)) {
    throw fraudError("invalid_fraud_rule", "weight must be an integer between 0 and 100");
  }
  if (config !== undefined && (typeof config !== "object" || config === null || Array.isArray(config))) {
    throw fraudError("invalid_fraud_rule", "config must be an object");
  }
  const existing = await getOrSeedFraudRules(client, orgId);
  const current = existing.find((r) => r.ruleKey === ruleKey);
  const { rows: [row] } = await client.query(
    `INSERT INTO cx_fraud_rules (org_id, rule_key, enabled, weight, config)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, rule_key) DO UPDATE
       SET enabled = EXCLUDED.enabled, weight = EXCLUDED.weight, config = EXCLUDED.config, updated_at = now()
     RETURNING *`,
    [
      orgId,
      ruleKey,
      enabled ?? current.enabled,
      weight ?? current.weight,
      JSON.stringify(config ?? current.config),
    ],
  );
  return normalizeRule(row);
}

async function loadOrder(client, orgId, orderId) {
  const { rows: [order] } = await client.query(
    `SELECT o.id, o.store_id, o.customer_id, o.total_minor, o.currency, o.status, o.created_at
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.id = $1 AND s.org_id = $2`,
    [orderId, orgId],
  );
  if (!order) throw fraudError("order_not_found", "no such order in this org");
  return order;
}

async function loadCustomerEmail(client, orgId, customerId) {
  if (!customerId) return null;
  const { rows: [customer] } = await client.query(
    "SELECT id, email FROM customers WHERE id = $1 AND org_id = $2",
    [customerId, orgId],
  );
  return customer ?? null;
}

// Each evaluator returns either { points, evidence } for a rule
// that fired, null for a rule that was evaluated and did not fire,
// or { unknown: "<reason>" } for a rule that could not be
// evaluated at all. Unknowns contribute 0 and are never guesses.
async function evaluateVelocity(client, order, rule) {
  const { windowHours, maxOrders } = rule.config ?? {};
  if (!order.customer_id) return { unknown: "no customer linked to this order" };
  const window = Number(windowHours) || 24;
  const max = Number(maxOrders) || 5;
  const { rows: [{ n }] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.customer_id = $1 AND s.org_id = $2
        AND o.created_at <= $3 AND o.created_at > $3::timestamptz - ($4 || ' hours')::interval`,
    [order.customer_id, order.org_id, order.created_at, String(window)],
  );
  if (n > max) {
    return { points: rule.weight, evidence: { ordersInWindow: n, maxOrders: max, windowHours: window } };
  }
  return null;
}

async function evaluateBillingShippingMismatch() {
  // No billing or shipping address is stored per order anywhere
  // in the schema — see the module header. Always unknown, 0.
  return { unknown: "no billing or shipping address is stored on the order" };
}

async function evaluateHighValueFirst(client, order, rule) {
  const { thresholdMinor } = rule.config ?? {};
  if (!order.customer_id) return { unknown: "no customer linked to this order" };
  const threshold = Number(thresholdMinor) || 0;
  const { rows: [{ n }] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      WHERE o.customer_id = $1 AND s.org_id = $2
        AND (o.created_at, o.id) < ($3, $4)`,
    [order.customer_id, order.org_id, order.created_at, order.id],
  );
  const isFirst = n === 0;
  if (isFirst && Number(order.total_minor) >= threshold) {
    return { points: rule.weight, evidence: { totalMinor: Number(order.total_minor), thresholdMinor: threshold, firstOrder: true } };
  }
  return null;
}

async function evaluateRepeatedFailedPayments(client, order, rule) {
  const { windowHours, maxFailures } = rule.config ?? {};
  if (!order.customer_id) return { unknown: "no customer linked to this order" };
  const window = Number(windowHours) || 24;
  const max = Number(maxFailures) || 3;
  const { rows: [{ n }] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM payment_intents pi
       JOIN merchant_orders o ON o.id = pi.order_id
       JOIN stores s ON s.id = o.store_id
      WHERE o.customer_id = $1 AND s.org_id = $2 AND pi.status = 'failed'
        AND pi.created_at <= $3 AND pi.created_at > $3::timestamptz - ($4 || ' hours')::interval`,
    [order.customer_id, order.org_id, order.created_at, String(window)],
  );
  if (n >= max) {
    return { points: rule.weight, evidence: { failedPayments: n, maxFailures: max, windowHours: window } };
  }
  return null;
}

async function evaluateDisposableEmail(client, order, rule) {
  const domains = (rule.config ?? {}).domains ?? [];
  if (!order.customer_id) return { unknown: "no customer linked to this order" };
  const customer = await loadCustomerEmail(client, order.org_id, order.customer_id);
  if (!customer || !customer.email) return { unknown: "no customer email on this order" };
  const domain = String(customer.email).split("@").pop().toLowerCase();
  if (domains.map((d) => String(d).toLowerCase()).includes(domain)) {
    return { points: rule.weight, evidence: { domain } };
  }
  return null;
}

const EVALUATORS = {
  velocity_orders: evaluateVelocity,
  billing_shipping_mismatch: evaluateBillingShippingMismatch,
  high_value_first_order: evaluateHighValueFirst,
  repeated_failed_payments: evaluateRepeatedFailedPayments,
  disposable_email: evaluateDisposableEmail,
};

// Scores one order against the enabled rules and, when the score
// reaches FRAUD_REVIEW_THRESHOLD, opens a 'flagged' review —
// hold for owner review only, never an order or payment change.
// Returns { score, triggered, unknown, review, existing } where
// `triggered` holds only the rules that fired, `unknown` holds
// the rules that could not be evaluated, and `review` is the
// created (or existing open) review row, or null when the score
// is below the threshold.
export async function scoreOrder(client, orgId, orderId) {
  const order = await loadOrder(client, orgId, orderId);
  order.org_id = orgId;
  // Idempotency first: one OPEN review per order, max. A second
  // call returns the existing review instead of opening another.
  const { rows: [existing] } = await client.query(
    `SELECT * FROM cx_fraud_reviews
      WHERE org_id = $1 AND order_id = $2 AND status IN ('flagged', 'reviewing')
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, orderId],
  );
  if (existing) {
    const stored = normalizeReview(existing);
    return {
      score: stored.score,
      triggered: stored.triggeredRules.filter((t) => !(t.evidence && t.evidence.unknown)),
      unknown: stored.triggeredRules
        .filter((t) => t.evidence && t.evidence.unknown)
        .map((t) => ({ rule: t.rule, reason: t.evidence.unknown })),
      review: stored,
      existing: true,
    };
  }
  const rules = await getOrSeedFraudRules(client, orgId);
  const triggered = [];
  const unknown = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const result = await EVALUATORS[rule.ruleKey](client, order, rule);
    if (!result) continue;
    if (result.unknown) {
      unknown.push({ rule: rule.ruleKey, reason: result.unknown });
    } else {
      triggered.push({ rule: rule.ruleKey, points: result.points, evidence: result.evidence });
    }
  }
  const score = Math.min(100, triggered.reduce((sum, t) => sum + t.points, 0));
  let review = null;
  if (score >= FRAUD_REVIEW_THRESHOLD) {
    const storedRules = [
      ...triggered,
      ...unknown.map((u) => ({ rule: u.rule, points: 0, evidence: { unknown: u.reason } })),
    ];
    const { rows: [row] } = await client.query(
      `INSERT INTO cx_fraud_reviews (org_id, store_id, order_id, score, triggered_rules, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'flagged') RETURNING *`,
      [orgId, order.store_id, orderId, score, JSON.stringify(storedRules)],
    );
    review = normalizeReview(row);
  }
  return { score, triggered, unknown, review, existing: false };
}

// Machine enforcement via the state_transitions table, the same
// lookup bi-leakage.mjs uses. Confirming fraud records the
// decision only — no automated consequence in this wave.
export async function transitionFraudReview(client, orgId, reviewId, toStatus, { memberId = null } = {}) {
  if (!FRAUD_REVIEW_STATUSES.includes(toStatus)) {
    throw fraudError("invalid_status", `unknown fraud review status: ${toStatus}`);
  }
  const { rows: [review] } = await client.query(
    "SELECT * FROM cx_fraud_reviews WHERE id = $1 AND org_id = $2",
    [reviewId, orgId],
  );
  if (!review) throw fraudError("fraud_review_not_found", "no such fraud review in this org");
  const { rows: [edge] } = await client.query(
    "SELECT 1 AS ok FROM state_transitions WHERE entity = 'cx_fraud_reviews' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [review.status, toStatus],
  );
  if (!edge) {
    throw fraudError(
      "invalid_transition",
      `fraud review cannot move from ${review.status} to ${toStatus}`,
    );
  }
  const { rows: [updated] } = await client.query(
    "UPDATE cx_fraud_reviews SET status = $1, reviewed_by = COALESCE($2, reviewed_by), updated_at = now() WHERE id = $3 RETURNING *",
    [toStatus, memberId, reviewId],
  );
  return normalizeReview(updated);
}

export async function getFraudReview(client, orgId, reviewId) {
  const { rows: [review] } = await client.query(
    "SELECT * FROM cx_fraud_reviews WHERE id = $1 AND org_id = $2",
    [reviewId, orgId],
  );
  if (!review) throw fraudError("fraud_review_not_found", "no such fraud review in this org");
  return normalizeReview(review);
}

export async function listFraudReviews(client, orgId, { storeId = null, status = null, limit = 50 } = {}) {
  if (status !== null && !FRAUD_REVIEW_STATUSES.includes(status)) {
    throw fraudError("invalid_status", `unknown fraud review status: ${status}`);
  }
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId !== null) { params.push(storeId); conditions.push(`store_id = $${params.length}`); }
  if (status !== null) { params.push(status); conditions.push(`status = $${params.length}`); }
  params.push(Math.max(1, Math.min(500, Number(limit) || 50)));
  const { rows } = await client.query(
    `SELECT * FROM cx_fraud_reviews WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeReview);
}
