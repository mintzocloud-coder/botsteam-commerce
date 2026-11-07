// @botsteam-commerce/api — promotions (Master Spec Phase 2, P4).
//
// Pure DB functions: the caller supplies a pg client inside a
// transaction (the API handlers run them in withOrgTx; tests run
// them in asOrg). A promotion is born 'draft' and only the machine
// moves it — the database trigger refuses illegal transitions, so
// the API checks the current status first to turn that refusal
// into a clean 409 instead of a 500.
//
// Kind invariants are validated here, not just in Zod, because
// they span the promotion and its rules:
//   percentage_discount: every rule needs discount_bps.
//   fixed_discount:      every rule needs discount_minor.
//   threshold_discount:  min_subtotal_minor + a cart rule with a
//                        discount (bps or minor).
//   buy_x_get_y:         every rule needs buy_qty + get_qty.
//   bundle_price:        at least two product-scope rules, all
//                        carrying the SAME bundle_price_minor.
// A rule's target must exist when it names one: a product rule
// needs that product in this store; a collection/category rule
// needs that collection of that kind in this store. A cart rule
// has no target. These checks keep a promotion from silently
// discounting nothing.
//
// Errors: not-found returns null; wrong-state throws an Error
// with a machine-readable `code` the router translates to HTTP.

import { createPromotionBodySchema } from "@botsteam-commerce/commerce-core";

const PROMOTION_COLUMNS =
  "id, org_id, store_id, code, name, kind, status, starts_at, ends_at, priority, stackable, max_uses, max_uses_per_customer, min_subtotal_minor, currency, created_at, updated_at";

function toRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    promotion_id: row.promotion_id,
    scope: row.scope,
    target_id: row.target_id,
    discount_bps: row.discount_bps,
    discount_minor: row.discount_minor,
    buy_qty: row.buy_qty,
    get_qty: row.get_qty,
    get_discount_bps: row.get_discount_bps,
    bundle_price_minor: row.bundle_price_minor,
  };
}

function toPromotion(row, rules = []) {
  if (!row) return null;
  return {
    id: row.id,
    org_id: row.org_id,
    store_id: row.store_id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    status: row.status,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    priority: row.priority,
    stackable: row.stackable,
    max_uses: row.max_uses,
    max_uses_per_customer: row.max_uses_per_customer,
    min_subtotal_minor: row.min_subtotal_minor,
    currency: row.currency,
    created_at: row.created_at,
    updated_at: row.updated_at,
    rules: rules.map(toRule),
  };
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function validateRules(client, parsed) {
  const { kind, rules } = parsed;
  if (kind === "percentage_discount") {
    for (const rule of rules) {
      if (rule.discountBps === null || rule.discountBps === undefined) {
        throw coded("promotion_rule_invalid", "a percentage_discount rule needs discount_bps");
      }
    }
  } else if (kind === "fixed_discount") {
    for (const rule of rules) {
      if (rule.discountMinor === null || rule.discountMinor === undefined) {
        throw coded("promotion_rule_invalid", "a fixed_discount rule needs discount_minor");
      }
    }
  } else if (kind === "threshold_discount") {
    if (parsed.minSubtotalMinor === null || parsed.minSubtotalMinor === undefined) {
      throw coded("promotion_rule_invalid", "a threshold_discount needs min_subtotal_minor");
    }
    const cartRule = rules.find((r) => r.scope === "cart");
    if (!cartRule || (cartRule.discountBps == null && cartRule.discountMinor == null)) {
      throw coded("promotion_rule_invalid", "a threshold_discount needs a cart rule with a discount");
    }
  } else if (kind === "buy_x_get_y") {
    for (const rule of rules) {
      if (rule.buyQty == null || rule.getQty == null) {
        throw coded("promotion_rule_invalid", "a buy_x_get_y rule needs buy_qty and get_qty");
      }
    }
  } else if (kind === "bundle_price") {
    const members = rules.filter((r) => r.scope === "product");
    if (members.length < 2) {
      throw coded("promotion_rule_invalid", "a bundle_price needs at least two product rules");
    }
    const prices = new Set(members.map((r) => r.bundlePriceMinor));
    if (prices.size !== 1 || prices.has(null) || prices.has(undefined)) {
      throw coded("promotion_rule_invalid", "every bundle_price rule must carry the same bundle_price_minor");
    }
  }
  // Targets must exist, in this store, of the named kind.
  for (const rule of rules) {
    if (rule.scope === "product" && rule.targetId) {
      const { rows: [found] } = await client.query(
        "SELECT 1 FROM products WHERE id = $1 AND store_id = $2",
        [rule.targetId, parsed.storeId],
      );
      if (!found) throw coded("promotion_target_not_found", `no product ${rule.targetId} in this store`);
    }
    if ((rule.scope === "collection" || rule.scope === "category") && rule.targetId) {
      const { rows: [found] } = await client.query(
        "SELECT 1 FROM collections WHERE id = $1 AND store_id = $2 AND kind = $3",
        [rule.targetId, parsed.storeId, rule.scope],
      );
      if (!found) throw coded("promotion_target_not_found", `no ${rule.scope} ${rule.targetId} in this store`);
    }
    if (rule.scope === "cart" && rule.targetId) {
      throw coded("promotion_rule_invalid", "a cart rule has no target");
    }
  }
}

/** Create a promotion (draft) with its rules, in one transaction. */
export async function createPromotion(client, input) {
  const parsed = createPromotionBodySchema.parse(input);
  await validateRules(client, parsed);
  const { rows: [row] } = await client.query(
    `INSERT INTO promotions (org_id, store_id, code, name, kind, status, starts_at, ends_at,
       priority, stackable, max_uses, max_uses_per_customer, min_subtotal_minor, currency)
     VALUES ((SELECT org_id FROM stores WHERE id = $1), $1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING ${PROMOTION_COLUMNS}`,
    [
      parsed.storeId,
      parsed.code ?? null,
      parsed.name,
      parsed.kind,
      parsed.startsAt ?? null,
      parsed.endsAt ?? null,
      parsed.priority ?? 0,
      parsed.stackable ?? false,
      parsed.maxUses ?? null,
      parsed.maxUsesPerCustomer ?? null,
      parsed.minSubtotalMinor ?? null,
      parsed.currency,
    ],
  );
  const rules = [];
  for (const rule of parsed.rules) {
    const { rows: [ruleRow] } = await client.query(
      `INSERT INTO promotion_rules (promotion_id, scope, target_id, discount_bps, discount_minor,
         buy_qty, get_qty, get_discount_bps, bundle_price_minor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        row.id, rule.scope, rule.targetId ?? null, rule.discountBps ?? null,
        rule.discountMinor ?? null, rule.buyQty ?? null, rule.getQty ?? null,
        rule.getDiscountBps ?? null, rule.bundlePriceMinor ?? null,
      ],
    );
    rules.push(ruleRow);
  }
  return toPromotion(row, rules);
}

/** List a store's promotions, highest priority first. */
export async function listPromotions(client, { orgId, storeId }) {
  const { rows } = await client.query(
    `SELECT ${PROMOTION_COLUMNS} FROM promotions WHERE org_id = $1 AND store_id = $2 ORDER BY priority DESC, created_at DESC`,
    [orgId, storeId],
  );
  if (rows.length === 0) return [];
  const { rows: ruleRows } = await client.query(
    "SELECT * FROM promotion_rules WHERE promotion_id = ANY($1::uuid[]) ORDER BY promotion_id",
    [rows.map((r) => r.id)],
  );
  const rulesByPromo = new Map(rows.map((r) => [r.id, []]));
  for (const rule of ruleRows) rulesByPromo.get(rule.promotion_id).push(rule);
  return rows.map((r) => toPromotion(r, rulesByPromo.get(r.id)));
}

/** One promotion by id, with its rules (store-scoped). */
export async function getPromotion(client, { orgId, storeId, promotionId }) {
  const { rows: [row] } = await client.query(
    `SELECT ${PROMOTION_COLUMNS} FROM promotions WHERE org_id = $1 AND store_id = $2 AND id = $3`,
    [orgId, storeId, promotionId],
  );
  if (!row) return null;
  const { rows: ruleRows } = await client.query(
    "SELECT * FROM promotion_rules WHERE promotion_id = $1",
    [promotionId],
  );
  return toPromotion(row, ruleRows);
}

async function movePromotion(client, { orgId, storeId, promotionId, from, to, code }) {
  const promotion = await getPromotion(client, { orgId, storeId, promotionId });
  if (!promotion) return null;
  if (!from.includes(promotion.status)) {
    throw coded(code, `only a ${from.join(" or ")} promotion can move to ${to}`);
  }
  const { rows: [row] } = await client.query(
    `UPDATE promotions SET status = $1, updated_at = now() WHERE id = $2 RETURNING ${PROMOTION_COLUMNS}`,
    [to, promotionId],
  );
  return toPromotion(row, promotion.rules);
}

/** draft/paused -> active. */
export async function activatePromotion(client, args) {
  return movePromotion(client, { ...args, from: ["draft", "paused"], to: "active", code: "promotion_not_activatable" });
}

/** active -> paused. */
export async function pausePromotion(client, args) {
  return movePromotion(client, { ...args, from: ["active"], to: "paused", code: "promotion_not_active" });
}

/** draft/active -> archived. */
export async function archivePromotion(client, args) {
  return movePromotion(client, { ...args, from: ["draft", "active"], to: "archived", code: "promotion_not_archivable" });
}
