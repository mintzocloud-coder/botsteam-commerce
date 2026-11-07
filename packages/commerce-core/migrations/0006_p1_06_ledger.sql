-- P1-06 migration: balanced money ledger + FX.
-- Authority for DDL + RLS. packages/commerce-core/src/schema.mjs is the
-- typed mirror; src/ledger.test.mjs asserts they match (drift test).
--
-- Double-entry rules (enforced here, not just in the app):
-- * A journal (ledger_journals) groups entries into one balanced
--   transaction. Balance is enforced PER CURRENCY inside the journal
--   by a DEFERRABLE constraint trigger (check_journal_balanced) that
--   fires at COMMIT — a journal is built entry-by-entry inside one
--   transaction, so the check cannot fire after each row.
-- * Ledger amounts are BIGINT minor units (an int tops out near
--   21M in minor units — too small for an org's lifetime ledger).
-- * An entry's currency MUST equal its account's currency, and the
--   entry, account and journal must all belong to the same org
--   (check_entry_fx trigger, BEFORE INSERT OR UPDATE).
-- * FX is pinned at entry time: when the entry currency differs from
--   the journal's reporting currency, fx_rate AND base_amount_minor
--   must both be present and base_amount_minor must equal
--   ROUND(amount_minor * fx_rate). Entries in the reporting currency
--   must carry NO fx fields. Never edit a pinned rate — insert a new
--   fx_rates row; "current" = latest valid_from <= now < valid_until
--   (get_fx_rate()).
-- * Ledger entries are APPEND-ONLY: corrections are reversing entries
--   in a new journal, never edits or deletes.
-- * fx_rates is GLOBAL config (no org) — it has NO RLS. The app role
--   gets SELECT + INSERT (a rate feed worker inserts new rows); never
--   UPDATE/DELETE a pinned rate.

-- ---- fx_rates (global, no RLS) ----
CREATE TABLE IF NOT EXISTS fx_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  base_currency CHAR(3) NOT NULL,
  quote_currency CHAR(3) NOT NULL,
  rate NUMERIC(18, 8) NOT NULL CHECK (rate > 0),
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_until > valid_from),
  CHECK (base_currency <> quote_currency),
  UNIQUE (base_currency, quote_currency, valid_from)
);
CREATE INDEX IF NOT EXISTS fx_rates_lookup_idx ON fx_rates (base_currency, quote_currency, valid_from);

-- Latest currently-valid rate, or NULL when none is pinned.
CREATE OR REPLACE FUNCTION get_fx_rate(p_base CHAR(3), p_quote CHAR(3)) RETURNS NUMERIC AS $$
  SELECT rate FROM fx_rates
  WHERE base_currency = p_base AND quote_currency = p_quote
    AND valid_from <= now() AND valid_until > now()
  ORDER BY valid_from DESC
  LIMIT 1;
$$ LANGUAGE sql STABLE;

-- ---- ledger_journals ----
CREATE TABLE IF NOT EXISTS ledger_journals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  reporting_currency CHAR(3) NOT NULL,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_journals_org_id_idx ON ledger_journals (org_id);

-- ---- ledger_accounts ----
CREATE TABLE IF NOT EXISTS ledger_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  currency CHAR(3) NOT NULL,
  is_system BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE INDEX IF NOT EXISTS ledger_accounts_org_id_idx ON ledger_accounts (org_id);

-- ---- ledger_entries (append-only) ----
CREATE TABLE IF NOT EXISTS ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  journal_id UUID NOT NULL REFERENCES ledger_journals (id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES ledger_accounts (id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('debit', 'credit')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL,
  fx_rate NUMERIC(18, 8),
  base_amount_minor BIGINT,
  reference_type TEXT,
  reference_id UUID,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((fx_rate IS NULL) = (base_amount_minor IS NULL))
);
CREATE INDEX IF NOT EXISTS ledger_entries_journal_id_idx ON ledger_entries (journal_id);
CREATE INDEX IF NOT EXISTS ledger_entries_account_id_idx ON ledger_entries (account_id);
CREATE INDEX IF NOT EXISTS ledger_entries_org_reference_idx ON ledger_entries (org_id, reference_type, reference_id);

-- Entry consistency: same org everywhere, currency matches the account,
-- FX fields exactly when the currency differs from the journal's
-- reporting currency, and the converted amount is exact.
CREATE OR REPLACE FUNCTION check_entry_fx() RETURNS trigger AS $$
DECLARE
  acct_org UUID;
  acct_currency CHAR(3);
  jrnl_org UUID;
  jrnl_currency CHAR(3);
BEGIN
  SELECT org_id, currency INTO acct_org, acct_currency FROM ledger_accounts WHERE id = NEW.account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger entry references an unknown account';
  END IF;
  SELECT org_id, reporting_currency INTO jrnl_org, jrnl_currency FROM ledger_journals WHERE id = NEW.journal_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ledger entry references an unknown journal';
  END IF;
  IF NEW.org_id <> acct_org OR NEW.org_id <> jrnl_org THEN
    RAISE EXCEPTION 'ledger entry, account and journal must belong to the same org';
  END IF;
  IF NEW.currency <> acct_currency THEN
    RAISE EXCEPTION 'ledger entry currency must equal its account currency';
  END IF;
  IF NEW.currency = jrnl_currency THEN
    IF NEW.fx_rate IS NOT NULL OR NEW.base_amount_minor IS NOT NULL THEN
      RAISE EXCEPTION 'entries in the reporting currency must not carry FX fields';
    END IF;
  ELSE
    IF NEW.fx_rate IS NULL OR NEW.base_amount_minor IS NULL THEN
      RAISE EXCEPTION 'foreign-currency entries must pin fx_rate and base_amount_minor';
    END IF;
    IF NEW.base_amount_minor <> ROUND(NEW.amount_minor * NEW.fx_rate) THEN
      RAISE EXCEPTION 'base_amount_minor must equal ROUND(amount_minor * fx_rate)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_entry_fx ON ledger_entries;
CREATE TRIGGER check_entry_fx BEFORE INSERT OR UPDATE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION check_entry_fx();

-- Balance: for every currency in the journal, debits must equal credits.
-- DEFERRABLE so a journal can be built entry-by-entry in one transaction.
CREATE OR REPLACE FUNCTION check_journal_balanced() RETURNS trigger AS $$
DECLARE
  bad_currency CHAR(3);
BEGIN
  SELECT currency INTO bad_currency FROM ledger_entries
  WHERE journal_id = COALESCE(NEW.journal_id, OLD.journal_id)
  GROUP BY currency
  HAVING SUM(CASE WHEN entry_type = 'debit' THEN amount_minor ELSE -amount_minor END) <> 0
  LIMIT 1;
  IF bad_currency IS NOT NULL THEN
    RAISE EXCEPTION 'journal % is not balanced for currency %', COALESCE(NEW.journal_id, OLD.journal_id), bad_currency;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS check_journal_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER check_journal_balanced
  AFTER INSERT OR UPDATE OR DELETE ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- Ledger entries are append-only: corrections are reversing entries.
CREATE OR REPLACE FUNCTION prevent_ledger_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries are append-only: post a reversing journal instead';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS prevent_ledger_change ON ledger_entries;
CREATE TRIGGER prevent_ledger_change BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_ledger_change();

-- ---- row-level security (FORCED, org_id is a direct column) ----
ALTER TABLE ledger_journals ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_journals FORCE ROW LEVEL SECURITY;
ALTER TABLE ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_isolation ON ledger_journals;
CREATE POLICY org_isolation ON ledger_journals FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON ledger_accounts;
CREATE POLICY org_isolation ON ledger_accounts FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

DROP POLICY IF EXISTS org_isolation ON ledger_entries;
CREATE POLICY org_isolation ON ledger_entries FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));

GRANT USAGE ON SCHEMA public TO commerce_app;
GRANT SELECT, INSERT ON fx_rates TO commerce_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ledger_journals, ledger_accounts, ledger_entries TO commerce_app;
