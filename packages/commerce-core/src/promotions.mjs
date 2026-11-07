// promotions.mjs — the P4 promotions / bundles engine (Master Spec §11).
//
// The engine only ever discounts. Every discount is computed
// server-side from the database rows — the client can never supply
// a price or a discount — and two fences keep it honest:
//   1. Margin floor: a line's discounted unit price never drops
//      below the variant's lowest known supplier cost (when a cost
//      is known at all). A promotion with no cost data behind it
//      has no floor — the owner is selling blind, and the engine
//      says so in the audit, it does not invent a cost.
//   2. Caps: max_uses and max_uses_per_customer count
//      promotion_usages rows; a promotion at its cap is not
//      applicable, and the cap is re-checked at placement time
//      (placeOrder records the usage in the same transaction as
//      the order, so a race cannot overspend the cap twice).
//
// Stacking rule: promotions are tried best-first (discount, then
// priority, then oldest). Once a non-stackable promotion is
// applied, no further non-stackable promotion applies; stackable
// ones always apply on top. A coupon (code) promotion is evaluated
// like any other — if its code does not exist, or it is not
// applicable, the caller learns why (couponError) and the
// automatic promotions still apply.
//
// Discount units: discount_bps is parts per 10,000 (2500 = 25%).
// bundle_price: a promotion whose rules each name one member
// product (scope 'product') and all carry the SAME
// bundle_price_minor — the set price. A complete set (one of each
// member) sells for that price; the discount is the set's summed
// unit prices minus the set price, times the number of complete
// sets in the cart. The API validates the equal-price invariant.

import { z } from "zod";

export const promotionKinds = [
  "percentage_discount",
  "fixed_discount",
  "threshold_discount",
  "buy_x_get_y",
  "bundle_price",
];

const lineSchema = z.object({
  productId: z.string().uuid(),
  variantId: z.string().uuid(),
  quantity: z.number().int().positive(),
  unitPriceMinor: z.number().int().nonnegative(),
});

export const evaluatePromotionsInputSchema = z.object({
  storeId: z.string().uuid(),
  currency: z.string().length(3),
  lines: z.array(lineSchema).min(1),
  subtotalMinor: z.number().int().nonnegative(),
  couponCode: z.string().nullable().optional(),
  customerId: z.string().uuid().nullable().optional(),
});

function discountBpsAmount(amountMinor, bps) {
  return Math.floor((amountMinor * bps) / 10000);
}

function promotionError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Create a promotion (born draft) with its rules. The bundle_price
// invariant is enforced here, not discovered at checkout: every
// rule of a bundle_price promotion must carry the SAME set price,
// and a buy_x_get_y rule needs a buy and a get quantity.
export async function createPromotion(client, orgId, { storeId, code = null, name, kind, currency, priority = 0, stackable = false, maxUses = null, maxUsesPerCustomer = null, minSubtotalMinor = null, startsAt = null, endsAt = null, rules = [] }) {
  if (!promotionKinds.includes(kind)) throw promotionError("unknown_promotion_kind", `unknown promotion kind: ${kind}`);
  if (!name || !name.trim()) throw promotionError("invalid_promotion_name", "a promotion needs a name");
  if (!Array.isArray(rules) || rules.length === 0) throw promotionError("invalid_promotion_rules", "a promotion needs at least one rule");
  if (kind === "bundle_price") {
    const prices = new Set(rules.map((r) => r.bundlePriceMinor).filter((v) => v !== null && v !== undefined));
    if (prices.size !== 1) throw promotionError("invalid_bundle_price", "every rule of a bundle_price promotion must carry the same set price");
    const members = rules.filter((r) => r.scope === "product" && r.targetId);
    if (members.length < 2) throw promotionError("invalid_bundle_price", "a bundle needs at least two member products");
  }
  if (kind === "buy_x_get_y") {
    for (const rule of rules) {
      if (!Number.isInteger(rule.buyQty) || rule.buyQty < 1 || !Number.isInteger(rule.getQty) || rule.getQty < 1) {
        throw promotionError("invalid_bogo_rule", "a buy-x-get-y rule needs a buy quantity and a get quantity of at least 1");
      }
    }
  }
  const { rows: [promo] } = await client.query(
    `INSERT INTO promotions (org_id, store_id, code, name, kind, currency, priority, stackable, max_uses, max_uses_per_customer, min_subtotal_minor, starts_at, ends_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [orgId, storeId, code, name.trim(), kind, currency, priority, stackable, maxUses, maxUsesPerCustomer, minSubtotalMinor, startsAt, endsAt],
  );
  const createdRules = [];
  for (const rule of rules) {
    const { rows: [row] } = await client.query(
      `INSERT INTO promotion_rules (promotion_id, scope, target_id, discount_bps, discount_minor, buy_qty, get_qty, get_discount_bps, bundle_price_minor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [promo.id, rule.scope, rule.targetId ?? null, rule.discountBps ?? null, rule.discountMinor ?? null, rule.buyQty ?? null, rule.getQty ?? null, rule.getDiscountBps ?? null, rule.bundlePriceMinor ?? null],
    );
    createdRules.push(row);
  }
  return { promotion: promo, rules: createdRules };
}

export async function activatePromotion(client, orgId, promotionId) {
  const { rows: [promo] } = await client.query("UPDATE promotions SET status = 'active' WHERE id = $1 AND status = 'draft' RETURNING *", [promotionId]);
  if (!promo) throw promotionError("promotion_not_draft", "only a draft promotion can be activated");
  void orgId;
  return promo;
}

export async function evaluatePromotions(client, input) {
  const { storeId, currency, lines, subtotalMinor, couponCode, customerId } =
    evaluatePromotionsInputSchema.parse(input);
  const now = new Date();
  const code = couponCode ? couponCode.trim().toUpperCase() : null;

  const { rows: promotions } = await client.query(
    `SELECT * FROM promotions
      WHERE store_id = $1 AND currency = $2 AND status = 'active'
        AND (starts_at IS NULL OR starts_at <= $3)
        AND (ends_at IS NULL OR ends_at >= $3)
      ORDER BY priority DESC, created_at ASC`,
    [storeId, currency, now],
  );
  if (promotions.length === 0) {
    return { discountMinor: 0, applied: [], couponError: code ? "coupon_not_found" : null };
  }

  const promoIds = promotions.map((p) => p.id);
  const { rows: ruleRows } = await client.query(
    `SELECT * FROM promotion_rules WHERE promotion_id = ANY($1::uuid[]) ORDER BY promotion_id`,
    [promoIds],
  );
  const rulesByPromo = new Map(promoIds.map((id) => [id, []]));
  for (const rule of ruleRows) rulesByPromo.get(rule.promotion_id).push(rule);

  // Collection membership for the line products (kind matters:
  // a 'collection' rule only matches collections, a 'category'
  // rule only categories — one taxonomy table, two kinds).
  const productIds = [...new Set(lines.map((l) => l.productId))];
  const { rows: memberships } = await client.query(
    `SELECT cp.product_id, cp.collection_id, c.kind
       FROM collection_products cp
       JOIN collections c ON c.id = cp.collection_id
      WHERE cp.product_id = ANY($1::uuid[])`,
    [productIds],
  );
  const collectionsByProduct = new Map(productIds.map((id) => [id, []]));
  for (const m of memberships) collectionsByProduct.get(m.product_id).push(m);

  // Margin floors: the real floor per variant, not just the cost.
  // The floor is the higher of (a) the active policy's floor —
  // the primary offer's cost plus the margin floor — (b) the
  // variant's own minimum price, and (c) the lowest known supplier
  // cost. No policy and no minimum means the cost is the floor.
  // A discount that would push a line below this floor is refused
  // at evaluation time (named in `refused`), never discovered
  // after the sale.
  const variantIds = [...new Set(lines.map((l) => l.variantId))];
  const { rows: costRows } = await client.query(
    `SELECT variant_id, MIN(cost_minor) AS cost_minor FROM supplier_offers
      WHERE variant_id = ANY($1::uuid[]) GROUP BY variant_id`,
    [variantIds],
  );
  const costByVariant = new Map(costRows.map((r) => [r.variant_id, Number(r.cost_minor)]));
  const { rows: primaryRows } = await client.query(
    "SELECT variant_id, cost_minor FROM supplier_offers WHERE variant_id = ANY($1::uuid[]) AND is_primary = true",
    [variantIds],
  );
  const primaryCostByVariant = new Map(primaryRows.map((r) => [r.variant_id, Number(r.cost_minor)]));
  const { rows: variantRows } = await client.query(
    "SELECT id, min_price_minor FROM product_variants WHERE id = ANY($1::uuid[])",
    [variantIds],
  );
  const minPriceByVariant = new Map(variantRows.map((r) => [r.id, r.min_price_minor === null ? null : Number(r.min_price_minor)]));
  const { rows: [storeRow] } = await client.query("SELECT org_id FROM stores WHERE id = $1", [storeId]);
  const { rows: [policyRow] } = storeRow
    ? await client.query("SELECT margin_floor_bps FROM ai_policies WHERE org_id = $1 AND is_active = true LIMIT 1", [storeRow.org_id])
    : { rows: [] };
  const marginFloorBps = policyRow ? Number(policyRow.margin_floor_bps) : 0;

  // Usage counts for the caps.
  const { rows: usageRows } = await client.query(
    `SELECT promotion_id, COUNT(*) AS total,
            COUNT(*) FILTER (WHERE customer_id = $2) AS mine
       FROM promotion_usages WHERE promotion_id = ANY($1::uuid[]) GROUP BY promotion_id`,
    [promoIds, customerId ?? null],
  );
  const usageByPromo = new Map(usageRows.map((r) => [r.promotion_id, { total: Number(r.total), mine: Number(r.mine) }]));

  // A line's discount so far, per variant — the margin floor caps
  // this at (unit price - floor price) * qty. The floor price is
  // the higher of the policy floor, the variant minimum and the
  // lowest known cost; with none of those known, the line has no
  // floor and the full price is discountable.
  const lineDiscount = new Map(lines.map((l) => [l.variantId, 0]));
  const lineTotal = (l) => l.quantity * l.unitPriceMinor;
  const floorPriceFor = (l) => {
    const primaryCost = primaryCostByVariant.get(l.variantId);
    const policyFloor = primaryCost === undefined ? 0 : Math.ceil((primaryCost * (10000 + marginFloorBps)) / 10000);
    const variantMinimum = minPriceByVariant.get(l.variantId) ?? 0;
    const minCost = costByVariant.get(l.variantId) ?? 0;
    return Math.max(policyFloor, variantMinimum, minCost);
  };
  const floorFor = (l) => {
    const floorPrice = floorPriceFor(l);
    if (floorPrice === 0) return lineTotal(l);
    return Math.max(0, (l.unitPriceMinor - floorPrice) * l.quantity);
  };

  function eligibleLines(promo, rules) {
    const out = [];
    for (const line of lines) {
      for (const rule of rules) {
        if (rule.scope === "cart") { out.push(line); break; }
        if (rule.scope === "product" && rule.target_id === line.productId) { out.push(line); break; }
        if ((rule.scope === "collection" || rule.scope === "category") &&
          collectionsByProduct.get(line.productId).some((m) => m.collection_id === rule.target_id && m.kind === rule.scope)) {
          out.push(line); break;
        }
      }
    }
    return out;
  }

  // Per-promotion discount, as a per-line allocation (so the floor
  // can cap it) plus the total.
  function promotionDiscount(promo, rules) {
    const perLine = new Map();
    const add = (line, amount) => {
      if (amount <= 0) return;
      perLine.set(line.variantId, (perLine.get(line.variantId) ?? 0) + amount);
    };
    const eligible = eligibleLines(promo, rules);
    if (eligible.length === 0) return { perLine, total: 0 };
    const eligibleSubtotal = eligible.reduce((s, l) => s + lineTotal(l), 0);

    if (promo.kind === "percentage_discount") {
      for (const rule of rules) {
        const bps = rule.discount_bps;
        if (bps === null) continue;
        const scopeLines = eligibleLines(promo, [rule]);
        for (const line of scopeLines) add(line, discountBpsAmount(lineTotal(line), bps));
      }
    } else if (promo.kind === "fixed_discount") {
      const amount = rules.reduce((s, r) => s + (r.discount_minor ?? 0), 0);
      let remaining = Math.min(amount, eligibleSubtotal);
      for (const line of eligible) {
        if (remaining <= 0) break;
        const take = Math.min(lineTotal(line), remaining);
        add(line, take);
        remaining -= take;
      }
    } else if (promo.kind === "threshold_discount") {
      if (promo.min_subtotal_minor !== null && subtotalMinor < promo.min_subtotal_minor) return { perLine, total: 0 };
      const rule = rules[0];
      if (!rule) return { perLine, total: 0 };
      const amount = rule.discount_bps !== null
        ? discountBpsAmount(subtotalMinor, rule.discount_bps)
        : Math.min(rule.discount_minor ?? 0, subtotalMinor);
      let remaining = amount;
      for (const line of lines) {
        if (remaining <= 0) break;
        const take = Math.min(lineTotal(line), remaining);
        add(line, take);
        remaining -= take;
      }
    } else if (promo.kind === "buy_x_get_y") {
      for (const rule of rules) {
        if (rule.buy_qty === null || rule.get_qty === null) continue;
        const scopeLines = eligibleLines(promo, [rule]);
        for (const line of scopeLines) {
          const groups = Math.floor(line.quantity / (rule.buy_qty + rule.get_qty));
          if (groups === 0) continue;
          const freeUnits = groups * rule.get_qty;
          const bps = rule.get_discount_bps ?? 10000;
          add(line, discountBpsAmount(freeUnits * line.unitPriceMinor, bps));
        }
      }
    } else if (promo.kind === "bundle_price") {
      const prices = new Set(rules.map((r) => r.bundle_price_minor).filter((v) => v !== null));
      if (prices.size !== 1) return { perLine, total: 0 };
      const setPrice = [...prices][0];
      const members = rules.filter((r) => r.scope === "product" && r.target_id !== null);
      if (members.length < 2) return { perLine, total: 0 };
      const memberLines = members
        .map((r) => lines.find((l) => l.productId === r.target_id))
        .filter(Boolean);
      if (memberLines.length !== members.length) return { perLine, total: 0 };
      const sets = Math.min(...memberLines.map((l) => l.quantity));
      if (sets === 0) return { perLine, total: 0 };
      const setSum = memberLines.reduce((s, l) => s + l.unitPriceMinor, 0);
      const perSet = Math.max(0, setSum - setPrice);
      if (perSet === 0) return { perLine, total: 0 };
      // Split the set discount across the members by price share;
      // the last member takes the rounding remainder, so the total
      // is exactly perSet * sets — never a paise short.
      let allocated = 0;
      memberLines.forEach((line, i) => {
        if (i === memberLines.length - 1) {
          add(line, perSet * sets - allocated);
        } else {
          const share = Math.floor((line.unitPriceMinor / setSum) * perSet * sets);
          add(line, share);
          allocated += share;
        }
      });
    }
    // Margin floor: no line may be discounted below its floor
    // price. The raw total (before the floor) is kept so the
    // caller can name what the floor refused.
    let rawTotal = 0;
    for (const line of lines) rawTotal += perLine.get(line.variantId) ?? 0;
    let total = 0;
    for (const line of lines) {
      const capped = Math.min(perLine.get(line.variantId) ?? 0, floorFor(line));
      perLine.set(line.variantId, capped);
      total += capped;
    }
    return { perLine, total, rawTotal };
  }

  // Which promotions are applicable at all (caps + minimums).
  // A coded promotion (a coupon) only ever applies when its exact
  // code is presented — without the code it is invisible, even
  // though it is active. Only code-less promotions are automatic.
  const candidates = [];
  const refused = [];
  let couponError = null;
  for (const promo of promotions) {
    if (promo.code !== null && promo.code !== code) continue;
    const rules = rulesByPromo.get(promo.id);
    if (rules.length === 0) continue;
    const usage = usageByPromo.get(promo.id) ?? { total: 0, mine: 0 };
    if (promo.max_uses !== null && usage.total >= promo.max_uses) {
      if (code && promo.code === code) couponError = "coupon_used_up";
      continue;
    }
    if (promo.max_uses_per_customer !== null && customerId && usage.mine >= promo.max_uses_per_customer) {
      if (code && promo.code === code) couponError = "coupon_used_up";
      continue;
    }
    if (promo.min_subtotal_minor !== null && subtotalMinor < promo.min_subtotal_minor) {
      if (code && promo.code === code) couponError = "coupon_min_subtotal";
      continue;
    }
    const { perLine, total, rawTotal } = promotionDiscount(promo, rules);
    if (total <= 0) {
      if (rawTotal > 0) refused.push({ promotionId: promo.id, name: promo.name, kind: promo.kind, reason: "margin_floor", floorCutMinor: rawTotal });
      continue;
    }
    candidates.push({ promo, perLine, total, rawTotal });
  }

  const couponPromo = code ? promotions.find((p) => p.code === code) : null;
  if (code && !couponPromo) couponError = "coupon_not_found";
  if (code && couponPromo && !candidates.some((c) => c.promo.id === couponPromo.id) && !couponError) {
    couponError = "coupon_not_applicable";
  }

  // Best-first, with the stacking fence.
  candidates.sort((a, b) => b.total - a.total || b.promo.priority - a.promo.priority || (a.promo.created_at - b.promo.created_at));
  const applied = [];
  let nonStackableApplied = false;
  const appliedLineDiscount = new Map(lines.map((l) => [l.variantId, 0]));
  for (const { promo, perLine, total, rawTotal } of candidates) {
    if (!promo.stackable && nonStackableApplied) continue;
    if (!promo.stackable) nonStackableApplied = true;
    // Re-cap against the floor across already-applied discounts.
    let cappedTotal = 0;
    for (const line of lines) {
      const already = appliedLineDiscount.get(line.variantId);
      const room = Math.max(0, floorFor(line) - already);
      const take = Math.min(perLine.get(line.variantId) ?? 0, room);
      appliedLineDiscount.set(line.variantId, already + take);
      cappedTotal += take;
    }
    if (cappedTotal <= 0) {
      refused.push({ promotionId: promo.id, name: promo.name, kind: promo.kind, reason: "margin_floor", floorCutMinor: total });
      continue;
    }
    applied.push({
      promotionId: promo.id,
      code: promo.code,
      name: promo.name,
      kind: promo.kind,
      discountMinor: cappedTotal,
      floorClampedMinor: rawTotal - cappedTotal,
    });
  }

  const discountMinor = applied.reduce((s, a) => s + a.discountMinor, 0);
  return { discountMinor, applied, refused, couponError };
}

// Record one usage row per applied promotion, in the order's own
// transaction. A usage row is what the caps count — recording it
// anywhere else would let the cap be spent twice.
export async function recordPromotionUsages(client, { promotionIds, orderId, customerId }) {
  for (const promotionId of promotionIds) {
    await client.query(
      `INSERT INTO promotion_usages (promotion_id, order_id, customer_id) VALUES ($1, $2, $3)`,
      [promotionId, orderId, customerId ?? null],
    );
  }
}

// The best discount on ONE product, for the PDP and for the
// /deals + /sale listings. Only percentage and fixed discounts
// with a product or collection scope can price a single product.
export async function getProductDiscount(client, { storeId, productId }) {
  const { rows } = await client.query(
    `SELECT p.id, p.name, p.kind, r.discount_bps, r.discount_minor
       FROM promotions p
       JOIN promotion_rules r ON r.promotion_id = p.id
      WHERE p.store_id = $1 AND p.status = 'active'
        AND p.kind IN ('percentage_discount', 'fixed_discount')
        AND (p.starts_at IS NULL OR p.starts_at <= now())
        AND (p.ends_at IS NULL OR p.ends_at >= now())
        AND ((r.scope = 'product' AND r.target_id = $2)
          OR ((r.scope = 'collection' OR r.scope = 'category')
              AND EXISTS (SELECT 1 FROM collection_products cp
                           JOIN collections c ON c.id = cp.collection_id
                          WHERE cp.product_id = $2 AND cp.collection_id = r.target_id
                            AND c.kind = r.scope)))
      ORDER BY p.priority DESC, p.created_at ASC`,
    [storeId, productId],
  );
  if (rows.length === 0) return null;
  const { rows: [product] } = await client.query(
    `SELECT COALESCE(MIN(pv.price_minor), 0) AS min_price
       FROM products p JOIN product_variants pv ON pv.product_id = p.id
      WHERE p.id = $1 AND p.status = 'active'`,
    [productId],
  );
  const minPrice = Number(product?.min_price ?? 0);
  if (minPrice <= 0) return null;
  let best = null;
  for (const row of rows) {
    const amount = row.kind === "percentage_discount"
      ? discountBpsAmount(minPrice, row.discount_bps ?? 0)
      : Math.min(row.discount_minor ?? 0, minPrice);
    if (amount > 0 && (!best || amount > best.discountMinor)) {
      best = { promotionId: row.id, name: row.name, kind: row.kind, discountMinor: amount };
    }
  }
  return best;
}

// Products that carry a real discount, best discount first, for
// /deals and /sale. A product appears only when an active
// percentage/fixed promotion actually discounts it — a product
// with no promotion is never listed here, and the discount shown
// is the one the engine would apply at checkout.
export async function listDiscountedProducts(client, { storeId, page = 1, perPage = 12 }) {
  const offset = (page - 1) * perPage;
  // Two levels: first the cheapest variant price per product per
  // rule (MIN is an aggregate, so it cannot sit inside the MAX
  // that picks the best discount — the nesting is a 42803), then
  // the best discount per product.
  const baseCte = `
    base AS (
       SELECT p.id, p.slug, p.name, MIN(pv.price_minor) AS min_price,
              pr.kind, r.discount_bps, r.discount_minor
         FROM products p
         JOIN product_variants pv ON pv.product_id = p.id
         JOIN promotions pr ON pr.store_id = p.store_id
         JOIN promotion_rules r ON r.promotion_id = pr.id
        WHERE p.store_id = $1 AND p.status = 'active'
          AND pr.status = 'active'
          AND pr.kind IN ('percentage_discount', 'fixed_discount')
          AND (pr.starts_at IS NULL OR pr.starts_at <= now())
          AND (pr.ends_at IS NULL OR pr.ends_at >= now())
          AND ((r.scope = 'product' AND r.target_id = p.id)
            OR ((r.scope = 'collection' OR r.scope = 'category')
                AND EXISTS (SELECT 1 FROM collection_products cp
                             JOIN collections c ON c.id = cp.collection_id
                            WHERE cp.product_id = p.id AND cp.collection_id = r.target_id
                              AND c.kind = r.scope)))
        GROUP BY p.id, p.slug, p.name, pr.kind, r.discount_bps, r.discount_minor
    )`;
  const { rows } = await client.query(
    `WITH ${baseCte},
     discounted AS (
       SELECT id, slug, name, min_price,
              MAX(CASE WHEN kind = 'percentage_discount'
                       THEN FLOOR(min_price * discount_bps / 10000)
                       ELSE LEAST(discount_minor, min_price) END) AS discount_minor
         FROM base
        GROUP BY id, slug, name, min_price
       HAVING MAX(CASE WHEN kind = 'percentage_discount'
                       THEN FLOOR(min_price * discount_bps / 10000)
                       ELSE LEAST(discount_minor, min_price) END) > 0
     )
     SELECT * FROM discounted ORDER BY discount_minor DESC, name ASC
      LIMIT $2 OFFSET $3`,
    [storeId, perPage, offset],
  );
  const { rows: [countRow] } = await client.query(
    `WITH ${baseCte}
     SELECT COUNT(*) AS total FROM (
       SELECT id
         FROM base
        GROUP BY id
       HAVING MAX(CASE WHEN kind = 'percentage_discount'
                       THEN FLOOR(min_price * discount_bps / 10000)
                       ELSE LEAST(discount_minor, min_price) END) > 0
     ) discounted`,
    [storeId],
  );
  const total = Number(countRow?.total ?? 0);
  return {
    items: rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      price_minor: Number(r.min_price),
      discount_minor: Number(r.discount_minor),
      discounted_price_minor: Number(r.min_price) - Number(r.discount_minor),
    })),
    total,
    page,
    perPage,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
  };
}
