# Import / Export tests — Master Spec v1.1 §35, §41

How the catalog import/export surface is verified, what the measured
numbers are, and what is still not covered. The schema the tests run
against is `docs/commerce/IMPORT_EXPORT_SCHEMA.md`.

## Test files

| File | Tests | What it covers |
| --- | --- | --- |
| `packages/commerce-core/src/spreadsheet.test.mjs` | 5 | XLSX reader/writer round-trip (shared strings, DEFLATE, cached formulas, valueless formula → null), CSV RFC 4180 + BOM, limits and refusals (`.xls`, >25 MB), Excel serial dates |
| `packages/commerce-core/src/imports.test.mjs` | 9 | Engine: template, two-country happy path, export→edit→re-import round-trip, error cases, rollback, min-price floor, CSV + `.xls`, retry, 5,000-row benchmark |
| `apps/storefront/src/imports-pages.test.mjs` | 3 | Admin wizard over real HTTP: list/upload form/template + catalog downloads, upload → validate → commit → rollback end to end, >50% price change needs explicit confirmation |

Run them with `npm test` (serial, `--test-concurrency=1` — every file
resets the same disposable database). The engine tests run the
`TEST_DATABASE_URL` database; the admin tests spin up the real
storefront server on an ephemeral port with an owner session.

## §35.7 benchmark — measured 8 November 2026

5,000 products seeded with `generate_series`, then:

| Step | Measured |
| --- | --- |
| Export the catalog (XLSX) | 413–493 ms |
| Validate the re-import (dry-run, 50 prices edited 19.99 → 29.99) | 1,390–1,682 ms |
| Commit the re-import | 1,165–1,249 ms |

Result: **exactly 50 updates, 0 invalid, 0 other changes** — the
dry-run diff is exact at 5,000 rows. (The commit passes
`confirmedRisky: true` in the test because 19.99 → 29.99 is +50.05%,
which the wizard correctly flags for an explicit confirmation.)

## What the engine tests prove

- **Happy path, two countries**: one org, a US store (USD) and an IN
  store (INR) import the same workbook shape; 11 creates per store
  (2 products + 2 variants + 2 prices + inventory + SEO + image +
  offer + translation). Brand "Acme" is created at commit, not at
  validation. A dry-run writes 0 products before commit.
- **Round-trip**: seed → export → edit one selling price and one
  meta title → re-import reports exactly 2 updates, everything else
  unchanged.
- **Error cases**: 9 invalid + 1 duplicate + 3 creates in one file
  (bad currency, compare-at below price, selling below minimum,
  reserved above available, unknown supplier, localhost image URL,
  `.pdf` image URL, bad handle, duplicate handle). The good rows
  still apply; the bad rows are listed with their errors.
- **Rollback**: restores 1 price update and deletes the created rows.
  Brands and supplier products created by the import are NOT rolled
  back (org-level reference data); a record changed after the import
  is skipped and listed as a conflict.
- **Min-price floor**: with a bounded-autonomy policy (1000 bps) +
  offer cost 1000 + variant minimum 1500, price 1400 fails the floor
  (floor 1500, source `variant_minimum`); price 1600 passes.
- **CSV + `.xls`**: a CSV with `mapping.csvSheet = "Products"`
  commits; an `.xls` file fails validation with
  `legacy_xls_unsupported` (the format is never parsed).
- **Retry**: after deleting a variant and marking its row failed, a
  retry applies 2 rows — the variant and its price, which lives on
  the variant row.
- **Cross-sheet checks**: a Variants-create without a Prices row
  carrying a selling price is invalid; a Prices-create without a
  Variants-create is invalid; Inventory / Images / SupplierOffers
  rows referencing a planned variant with no Variants-create are
  invalid.

## What the admin tests prove

- The list page, upload form (multipart), `.xlsx` and `.csv`
  templates, and the catalog export download all render/serve for
  the owner; a missing session gets the generic 404.
- The full wizard runs over HTTP: multipart upload → validate →
  commit → rollback, with the product actually present in the
  database after commit and gone after rollback.
- A >50% price change cannot commit until the owner ticks the
  confirmation checkbox; without it the detail page shows the
  refusal, with it the commit completes.

## Deliberate limits (not bugs)

- `.xls` (legacy Excel) is refused, never guessed at.
- Formulas are never executed — only the cached value is read; a
  formula without a cached value reads as null.
- Exported cells are sanitized (a leading `'` is added when a string
  starts with `=`, `+`, `-`, `@`, `|`, `%`); the reader strips it
  back on re-import, so a round-trip is exact.
- `cost_amount` is always null in exports — supplier cost never
  leaks into a price sheet.
- Sheets with no backing table (Bundles, BundleComponents,
  B2BPricing, Markets, Metafields, ShippingProfiles, DigitalAssets)
  are validated for shape and reported as skipped with a reason —
  never applied, never faked as applied.
- The import never calls BEGIN/COMMIT itself: it runs inside the
  caller's transaction (the admin request's org transaction). A
  commit re-validates fresh; if any sheet gained bad rows since the
  reviewed dry-run, the import fails with `import_changed` and the
  owner must re-validate.
