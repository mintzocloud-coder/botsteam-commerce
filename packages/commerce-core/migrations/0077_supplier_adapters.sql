-- 0077_supplier_adapters.sql — 8-supplier adapter batch (no wave number;
-- built 2026-11-10; adds provider codes for the supplier adapters
-- ordered 10 Nov 2026: AliExpress, Spocket, Wholesale2B, Buy2Bee,
-- TopDawg).
--
-- The suppliers.adapter CHECK (migration 0036, which superseded the
-- frozen 0002 CHECK) does not list these codes — registerSupplier()
-- for any of them fails at the DB with suppliers_adapter_check (23514).
-- 'printify' and 'doba' were already in the 0036 list, so they need no
-- entry here. 'saleyee' is NOT added: its API live status is unverified
-- (2022 doc); it gets its own migration only if confirmed live.
-- 0002, 0036 and 0076 are frozen once pushed — drop + re-add, same
-- pattern as 0036/0076.
--
-- New machine rows: 0 (constraint-only change; state total stays 841).
-- Migrations: 75 -> 76 in the setup list (76 -> 77 files on disk;
-- 0069_media_generation.sql stays parked and out of the list).
ALTER TABLE suppliers DROP CONSTRAINT IF EXISTS suppliers_adapter_check;
ALTER TABLE suppliers ADD CONSTRAINT suppliers_adapter_check
  CHECK (adapter IN ('test', 'cj', 'banggood', 'aliexpress', 'spocket', 'wholesale2b', 'buy2bee', 'topdawg', 'doba', 'printful', 'printify', 'bigbuy', 'hypersku', 'eprolo', 'zendrop', 'custom_url'));
