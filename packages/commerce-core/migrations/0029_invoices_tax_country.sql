-- 0029_invoices_tax_country.sql — the invoice's tax is country-aware.
--
-- Harshal (7 Nov 2026): the store launches worldwide, so the
-- invoice must show whatever tax applies in the ORDER'S country —
-- VAT, GST, sales tax, whatever the store's tax rule for that
-- country names — never GST-only language. The tax line already
-- snapshots the rule's name and rate (0027); what was missing was
-- the country itself. This adds tax_country — the priced quote's
-- destination country — so the invoice states which country's tax
-- it is. Nullable for invoices issued before this column (none in
-- production yet: nothing is deployed).
--
-- No tax registration number is added here: no merchant carries one
-- yet, and an invoice must never invent one. A GSTIN / VAT number
-- is a separate owner-supplied field for when Harshal wants it
-- printed.

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tax_country CHAR(2);
