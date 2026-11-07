# @botsteam-commerce/commerce-core

Commerce V2 domain core (P1-01 + P1-02): org / store / brand / merchant /
member schema plus product / variant / supplier mapping (Drizzle), Zod
insert validation, and RLS via migration SQL.

## Tables

- P1-01: `organizations`, `brands`, `stores`, `domains`, `merchants`,
  `organization_members`.
- P1-02: `suppliers`, `supplier_products`, `products`, `product_variants`,
  `product_options`, `product_option_values`, `variant_option_values`,
  `supplier_offers`.
- P1-03: `carts`, `cart_items`, `price_quotes`, `checkout_sessions`,
  `checkout_lines`.
- Deferred explicitly (later items, not omissions): categories,
  inventory_snapshots, landed_costs.

## Money rules (enforced in the database, not just the app)

- All money is integer minor units — never floats.
- `price_quotes` are immutable (trigger raises on UPDATE/DELETE). A new
  price means a new quote row; "current" = latest row with
  `valid_from <= now < valid_until`.
- `checkout_lines.line_total_minor` is a generated column
  (`unit_price_minor * quantity`).
- `checkout_sessions.total_minor` is maintained only by the
  `sync_checkout_total` trigger; the app never writes it, and payment
  (P1-04) recomputes the total from lines instead of trusting it.
- Guest session tokens are stored as SHA-256 hashes only, never raw.

## Layout

- `migrations/0001_p1_01_org_store.sql` — authority for DDL + RLS.
- `src/schema.mjs` — typed Drizzle mirror of the tables.
- `src/validation.mjs` — Zod insert schemas (first fence; DB CHECKs are second).
- `src/index.mjs` — `createDrizzle(pool)`; the caller supplies the `pg` Pool,
  this package never opens its own connection (ADR-006).

## Tenancy / RLS

Every table has row-level security, FORCED (applies even to the table owner).
A session declares its org with transaction-local `app.org_id`:

```sql
SELECT set_config('app.org_id', '<org-uuid>', true);
```

Unset `app.org_id` matches nothing — fail closed. `organizations` rows match
on their own id; all other tables match on `org_id`; `domains` match through
their store. One primary domain per store (partial unique index).

Superusers bypass RLS even when FORCED, so the app (and the tests) connect
as the non-superuser role `commerce_app`, never as the table owner; the
migration grants it the table privileges. See `docs/commerce/DEV_SETUP.md`.

## Run the tests

```sh
TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
```

Without `TEST_DATABASE_URL` the tests skip loudly. See
`docs/commerce/DEV_SETUP.md`.
