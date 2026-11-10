-- 0076_banggood_supplier.sql — Banggood adapter (no wave number;
-- built 2026-11-10 against the official Banggood Open Platform v1
-- docs at api.banggood.com, verified 10 Nov 2026).
--
-- The Banggood adapter exists in packages/supplier
-- (banggood-provider.mjs, wired in createSupplierAdapter("banggood"))
-- and "banggood" is in KNOWN_PROVIDERS + supplierAdapterSchema, but
-- the suppliers.adapter CHECK (migration 0036, which superseded the
-- frozen 0002 CHECK) does not list it — registerSupplier("banggood")
-- fails at the DB with suppliers_adapter_check (23514). The CJ
-- adapter needed no migration because 'cj' was already in the 0036
-- list; Banggood was not, so the change lives here (0002 and 0036
-- are frozen once pushed — drop + re-add, same pattern as 0036).
--
-- New machine rows: 0 (constraint-only change; state total stays 841).
-- Migrations: 74 -> 75 in the setup list (75 -> 76 files on disk;
-- 0069_media_generation.sql stays parked and out of the list).
ALTER TABLE suppliers DROP CONSTRAINT IF EXISTS suppliers_adapter_check;
ALTER TABLE suppliers ADD CONSTRAINT suppliers_adapter_check
  CHECK (adapter IN ('test', 'cj', 'banggood', 'doba', 'printful', 'printify', 'bigbuy', 'hypersku', 'eprolo', 'zendrop', 'custom_url'));
