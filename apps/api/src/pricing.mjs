// @botsteam-commerce/api — pricing rules (P3-02 domain functions).
//
// Shipping + tax rules are owner-configured data, one per (store,
// country). The pricing engine (commerce-core) reads them; these
// functions are the owner-side management surface. A rule's currency
// must match the store's default currency — a freight rate quoted in
// another currency would price checkouts in the wrong money.
//
// Errors carry a .code the router maps to an HTTP error:
//   rule_exists (409), rule_not_found (404), rule_currency_mismatch (400).

function pricingError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toShippingRule(row) {
  return {
    id: row.id,
    store_id: row.store_id,
    country: row.country,
    rate_minor: row.rate_minor,
    free_above_minor: row.free_above_minor,
    currency: row.currency,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function toTaxRule(row) {
  return {
    id: row.id,
    store_id: row.store_id,
    country: row.country,
    name: row.name,
    rate_bps: row.rate_bps,
    inclusive: row.inclusive,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function assertRuleCurrency(client, storeId, currency) {
  const { rows: [store] } = await client.query("SELECT default_currency FROM stores WHERE id = $1", [storeId]);
  if (!store) throw pricingError("rule_not_found", "store not found");
  if (store.default_currency !== currency) {
    throw pricingError(
      "rule_currency_mismatch",
      `shipping rule currency must be the store's currency (${store.default_currency})`,
    );
  }
}

export async function listShippingRules(client, storeId) {
  const { rows } = await client.query(
    "SELECT id, store_id, country, rate_minor, free_above_minor, currency, created_at FROM shipping_rules WHERE store_id = $1 ORDER BY country ASC",
    [storeId],
  );
  return rows.map(toShippingRule);
}

export async function createShippingRule(client, orgId, storeId, input) {
  await assertRuleCurrency(client, storeId, input.currency);
  const { rows: [rule] } = await client.query(
    `INSERT INTO shipping_rules (org_id, store_id, country, rate_minor, free_above_minor, currency)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, storeId, input.country, input.rateMinor, input.freeAboveMinor ?? null, input.currency],
  ).catch((err) => {
    if (err.code === "23505") {
      throw pricingError("rule_exists", `a shipping rule for ${input.country} already exists for this store`);
    }
    throw err;
  });
  return toShippingRule(rule);
}

export async function deleteShippingRule(client, storeId, country) {
  const { rows: [rule] } = await client.query(
    "DELETE FROM shipping_rules WHERE store_id = $1 AND country = $2 RETURNING *",
    [storeId, country],
  );
  if (!rule) throw pricingError("rule_not_found", `no shipping rule for ${country} on this store`);
  return toShippingRule(rule);
}

export async function listTaxRules(client, storeId) {
  const { rows } = await client.query(
    "SELECT id, store_id, country, name, rate_bps, inclusive, created_at FROM tax_rules WHERE store_id = $1 ORDER BY country ASC",
    [storeId],
  );
  return rows.map(toTaxRule);
}

export async function createTaxRule(client, orgId, storeId, input) {
  const { rows: [rule] } = await client.query(
    `INSERT INTO tax_rules (org_id, store_id, country, name, rate_bps, inclusive)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [orgId, storeId, input.country, input.name, input.rateBps, input.inclusive ?? false],
  ).catch((err) => {
    if (err.code === "23505") {
      throw pricingError("rule_exists", `a tax rule for ${input.country} already exists for this store`);
    }
    throw err;
  });
  return toTaxRule(rule);
}

export async function deleteTaxRule(client, storeId, country) {
  const { rows: [rule] } = await client.query(
    "DELETE FROM tax_rules WHERE store_id = $1 AND country = $2 RETURNING *",
    [storeId, country],
  );
  if (!rule) throw pricingError("rule_not_found", `no tax rule for ${country} on this store`);
  return toTaxRule(rule);
}
