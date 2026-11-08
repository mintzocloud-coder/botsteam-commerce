# CATALOG_IMPORT_EXPORT_SPEC.md — Autonomous Commerce V2

Source: Master Spec v1.1 §35 / Blueprint v2 §64. Status: 2026-11-08
(Wave 0066; state total 672, migrations 66).

Promoted from `IMPORT_EXPORT_SCHEMA.md` (the canonical schema the
import wizard, the export writer, the templates and the tests all
share). That file remains the working schema document; this file is
the §64-named copy, kept in sync with it. If they disagree, the
importer/exporter code (`imports.mjs`, `exports.mjs`) and its tests
decide — fix both docs.

## Verification basis

- Read `IMPORT_EXPORT_SCHEMA.md` (179 lines) and the import/export
  code surface (`packages/commerce-core/src/imports.mjs`,
  `exports.mjs`, `import_job_rows` / `import_jobs` tables,
  migration 0044) on 2026-11-08.
- Versioned: every template carries `schema_version`; a file that
  names an older version is validated against that version's rules,
  never silently reinterpreted as the current one.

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

## 3. Matching keys, validation, commit

See `IMPORT_EXPORT_SCHEMA.md` §3 onwards for the matching-key
priority order, per-row validation and error reporting, and the
validate → commit two-phase import (import jobs are rows in
`import_jobs` / `import_job_rows`; a commit applies exactly the
validated rows). The acceptance evidence (§40.1 in the Enterprise
audit record): 5,000 products exported, 50 prices edited, re-import
updates exactly those 50, commit applies 50 (benchmark export
307 ms, validate 1101 ms, commit 1018 ms — measured on the test
run that produced the record, not a live-store claim).

## 4. Sample versioned templates

No sample `.xlsx` template files are shipped in the repo yet
(§64 asks for them; `IMPORT_EXPORT_SCHEMA.md` defines the schema
the templates must follow). The export writer itself generates a
workbook with the `ReadMe` sheet first, which is the de-facto
template: export a store's catalog, edit it, re-import it.
Generating standalone sample templates is open work, not claimed
done here.
