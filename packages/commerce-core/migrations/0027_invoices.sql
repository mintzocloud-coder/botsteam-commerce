-- 0027_invoices.sql — Phase 6 AI Suite workstream B: invoice generation.
--
-- invoices: one row per order, at most. An invoice is a legal snapshot,
-- not a live view: the amounts are copied from the order at issue time
-- (subtotal, freight, tax, discount, total, currency) and never change
-- afterwards, even if the order is later refunded or edited. The tax
-- rule's name and rate are snapshotted too, so the invoice always shows
-- what was actually charged. No GSTIN is stored: no merchant in this
-- system carries one yet, and an invoice must never invent a tax
-- registration number. When a GSTIN field lands on merchants, the
-- snapshot gains a column — never a backfilled guess.
--
-- The number comes from a global sequence (the order_number_seq
-- precedent, 0015): INV-000001, INV-000002, … — unique across the
-- whole system, no gaps by design of the sequence, no reuse. The first
-- view issues the invoice (idempotent: one invoice per order, the
-- number never changes); a void is the only move after issue, via the
-- seeded machine pair issued -> voided.
--
-- AI has no part in an invoice: the numbers come from the order row
-- and its priced components only. The AI service is never called here.

CREATE SEQUENCE IF NOT EXISTS invoice_number_seq;
GRANT USAGE, SELECT ON SEQUENCE invoice_number_seq TO commerce_app;

CREATE TABLE IF NOT EXISTS invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  store_id UUID NOT NULL REFERENCES stores (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES merchant_orders (id) ON DELETE CASCADE,
  invoice_number TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'voided')),
  subtotal_minor INTEGER NOT NULL CHECK (subtotal_minor >= 0),
  freight_minor INTEGER NOT NULL CHECK (freight_minor >= 0),
  tax_minor INTEGER NOT NULL CHECK (tax_minor >= 0),
  discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  total_minor INTEGER NOT NULL CHECK (total_minor >= 0),
  currency CHAR(3) NOT NULL,
  tax_rule_name TEXT,
  tax_rate_bps INTEGER CHECK (tax_rate_bps IS NULL OR (tax_rate_bps BETWEEN 0 AND 10000)),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id)
);
CREATE INDEX IF NOT EXISTS invoices_order_idx ON invoices (order_id);
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON invoices;
CREATE POLICY org_isolation ON invoices FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON invoices TO commerce_app;

INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('invoices', NULL, 'issued'),
  ('invoices', 'issued', 'voided')
ON CONFLICT DO NOTHING;
