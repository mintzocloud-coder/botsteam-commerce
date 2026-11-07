# Import/Export Schema — Enterprise Spreadsheet Catalog Operations (§35)

Master Spec v1.1 §35. This is the canonical schema for catalog
import/export. It is the contract the import wizard, the export
writer, the templates and the tests all share. Versioned: every
template carries `schema_version`; a file that names an older version
is validated against that version's rules, never silently
reinterpreted as the current one.

## 1. File formats

- **`.xlsx`** — read and written by the platform's own OOXML code
  (no third-party spreadsheet dependency): shared strings, inline
  strings, numbers, booleans, dates (Excel serials), cached formula
  values. Formulas are NEVER executed; a formula cell without a cached
  value is rejected with a row error. Macros are rejected outright.
- **`.csv`** — RFC 4180, UTF-8, header row required. Leading-zero
  SKUs/barcodes are preserved as text (a cell that looks numeric but
  is declared text stays text).
- **`.xls`** (legacy) — NOT parsed. The wizard returns a clear error
  with conversion instructions. No fake parse claim.
- **Export sanitization** — any exported cell whose text starts with
  `=`, `+`, `-`, `@`, `|` or `%` is prefixed with a single quote in
  the file (CSV injection defense). The stored value is unchanged.

## 2. Canonical sheets and columns

One workbook, one sheet per entity (missing sheets = "no change" for
that entity, never "delete everything"). `ReadMe` is always first.

| Sheet | Key columns |
|---|---|
| `ReadMe` | schema_version, store, generated_at, instructions, column glossary |
| `Products` | product_id, handle, title, subtitle, description_html_or_richtext, brand, product_type, category_id, status (draft/active/archived), tags, product_kind, country_of_origin, hs_code, tax_code |
| `Variants` | variant_id, product_id, sku, barcode, option1_name, option1_value, option2_name, option2_value, option3_name, option3_value, weight, weight_unit, length, width, height, shipping_profile_id, requires_shipping, status |
| `Prices` | variant_id, market_id, currency, cost_amount, selling_price, compare_at_price, minimum_allowed_price, effective_from, effective_to, tax_inclusion |
| `Inventory` | variant_id, location_id, supplier_id, available_quantity, reserved_quantity, lead_time_days, last_synced_at, inventory_policy |
| `Images` | product_id, variant_id, source_url, asset_id, position, alt_text, media_type, is_primary |
| `Collections` | collection_id, handle, title, description, status, parent_id |
| `Categories` | category_id, name, parent_id, slug |
| `SEO` | product_id, locale, meta_title, meta_description, canonical_path, slug, index_policy |
| `Metafields` | owner_id, owner_type, key, value, value_type |
| `Suppliers` | supplier_id, name, adapter, status |
| `SupplierOffers` | supplier_id, variant_id, supplier_product_id, cost_minor, currency, is_primary, moq |
| `ShippingProfiles` | shipping_profile_id, name, country, rate_minor, currency |
| `Bundles` | bundle_id, title, status, market_id, pricing_method, bundle_price, valid_from, valid_to |
| `BundleComponents` | bundle_id, variant_id, quantity, required, group_id |
| `B2BPricing` | company_group_id, variant_id, market_id, min_qty, max_qty, unit_price, currency, moq, order_multiple, effective_from, effective_to |
| `Markets` | market_id, country, currency, status |
| `Translations` | owner_id, owner_type, locale, field, value, status |
| `DigitalAssets` | asset_id, source_url, alt_text, media_type, rights_status |

Money is integer minor units in the database; the sheet shows decimal
amounts with the currency's precision, converted by the import with
an explicit rounding rule (half-up, per currency). `cost_amount` in
`Prices` NEVER overwrites `SupplierOffers.cost_minor` — master
supplier costs change only through the supplier sheet.

## 3. Matching keys (identity, in priority order)

1. Immutable internal IDs (`product_id`, `variant_id`, …) — preferred.
2. Unique `sku` + store.
3. Stable external ID (a `Metafields` key named `external_id`).
4. `handle` with collision safeguards (a handle that matches two
   products is a conflict, never a silent pick).

A row that matches nothing is a create (when the import type allows
it); a row that matches more than one is an error, never a guess.

## 4. Import types

`create`, `update`, `upsert`, `append_variants`, `stock_only`,
`price_only`, `seo_only`, `media_only`, `supplier_mapping`,
`translations`, `category_assignment`, `bundle_components`,
`b2b_tier_prices`. Each type restricts which sheets are read and
which fields may change; a `price_only` import cannot touch a title.

Blank means **unchanged** unless the import settings say otherwise
(`blank = clear` is an explicit per-run choice, shown in the preview).

## 5. Validation and integrity

- Strong typing: decimal money, ISO dates, booleans, allowed
  currencies, valid option groups, real tax/shipping IDs, required
  fields, max lengths.
- Duplicates: repeated SKUs in store scope, duplicate variants,
  duplicate products, bundle cycles, missing parents, invalid
  categories, nonexistent supplier relations — all row errors with
  sheet, row, column, bad value and the expected fix.
- Images: host allowlist, extension, dimensions, permissions; no
  blind fetch of every URL; no internal-network fetches (SSRF);
  failures are quarantined, not silently skipped.
- Stock: never oversell; a stale supplier feed does not override
  fresher authoritative inventory (compare `last_synced_at`).
- Concurrency: version check — if a product changed after the export
  the import was based on, the row is a conflict and is reported.
- Dependency order: product → variant → media/pricing/stock/bundle;
  partial failure keeps referential integrity (a failed variant does
  not leave an orphan product change half-applied).

## 6. Job lifecycle (one import = one durable job)

```
uploaded → validating (dry-run) → awaiting_approval → approved
  → committing → done | failed | rolled_back
```

- Dry-run returns create/update/unchanged/conflict/invalid/duplicate
  counts + the before/after diff (price/stock/currency changes
  shown) + margin-guardrail review + market availability.
- Approval: the owner confirms; risky bulk pricing, deletions or
  publication need an additional approval entry (the approvals
  machine, same as AI money actions).
- Commit is transactional by safe batch with an idempotency key; a
  retry replays only failed records. A recovery snapshot is taken
  before commit; rollback restores price/product/search state to the
  snapshot and logs what downstream actions could not be undone
  (e.g. an already-sent supplier order).
- Progress % is real (rows processed / rows total); cancellation is
  possible before commit. Files live in short-lived secure storage
  with expiring links. Every step writes audit entries (actor,
  IP/session, approval, before/after, scope, timestamp, correlation
  ID).

## 7. Export

- Complete catalog, selected/filtered products, by store/market/brand,
  by supplier, changed-since, out-of-stock, errors, unpublished
  drafts, SEO-incomplete, bundle data.
- Human-readable workbooks: frozen header, filters, validation
  dropdowns where practical, a separate error sheet, an instructions
  sheet, field data types, source store ID and generation timestamp.
- SKUs/barcodes are written as text (never scientific notation).
- Scheduled delivery (email/download) and secure expiring download
  URLs. Supplier feeds via authorized SFTP/CSV/API on configured
  schedules, with delta detection and alerts on parse errors, price
  shocks and missing stock.
- The existing report export (CSV/JSON/XLSX/PDF, P5-10) is preserved
  and reused for report-shaped exports; catalog export is a separate
  module on the same XLSX writer.

## 8. APIs (admin, owner-gated, CSRF-protected)

- `GET /admin/imports` — job history (source, uploader, mapping
  version, manifest, changed counts, error reports, recovery
  snapshot).
- `GET /admin/imports/templates` — downloadable sample templates +
  schema definition (this document, versioned).
- `POST /admin/imports/upload` — upload + sheet/row/column preview.
- `POST /admin/imports/:id/validate` — dry-run.
- `POST /admin/imports/:id/commit` — owner approval + commit.
- `POST /admin/imports/:id/rollback` — restore from snapshot.
- `POST /admin/imports/:id/retry-failed` — failed rows only.
- `GET /admin/imports/:id/errors.xlsx` — failed-row-only workbook.
- `GET /admin/exports` + `POST /admin/exports` — catalog export
  (filters, format, schedule).

## 9. Acceptance tests (§35.7)

1. Import new products with variants/media/SEO across two countries;
   verify exact records and store isolation.
2. Export → edit two prices + one SEO description → reimport; assert
   ONLY those fields changed.
3. 5,000-row file: progress, background processing, consistent row
   counts, documented performance.
4. Duplicate SKU, unknown supplier, missing image, invalid currency,
   broken relation, conflicting update: actionable row errors, no
   silent corruption.
5. Rollback a multi-product change; verify price, product, search
   index and logs return to a valid state.
6. Injection, malformed workbook, unauthorized import, forged store
   IDs, expired job links, concurrent imports.

## 10. Measured limits (to be filled by the benchmark, never claimed)

- Max file size, max rows per import, memory per 1,000 rows,
  rows/second throughput, concurrent import limit. The 5,000-row
  benchmark in the acceptance tests sets these numbers; the wizard
  shows them before upload.
