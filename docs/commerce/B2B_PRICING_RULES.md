# B2B_PRICING_RULES.md — Autonomous Commerce V2

Source: Master Spec §41 / Blueprint v2 §64 (§41 deliverable).
Status: 2026-11-08 (Wave 0066; state total 672, migrations 66).

NEW doc (the §41 deliverable was still MISSING). Built from
`packages/commerce-core/src/b2b.mjs` (migration 0051,
`b2b_companies`, `b2b_price_lists`, `b2b_price_list_items`,
`b2b_rfqs`, `b2b_quotations`, `b2b_purchase_orders`) and the
margin-floor engine (`ai-budgets.mjs`, `getVariantFloor`).
All money is integer minor units.

## Verification basis

- Read `b2b.mjs` in full and migration 0051 on 2026-11-08.
- Acceptance evidence: company registered + approved → RFQ
  below MOQ refused → quotation 19990 naming `store_price` →
  accepted → PO approved with a due date → converted order 19990
  with `customer_id` NULL → history lists the PO fulfilled,
  outstanding 19990, no D2C customer created (acceptance Req 9 /
  §40.3).

## 1. Companies

- A B2B customer is a company (`b2b_companies`): name, tax id,
  billing address, credit status, `credit_limit_minor`,
  `payment_terms`. Contacts live under it (`b2b_company_contacts`).
- Company machine: pending → approved / rejected / suspended;
  suspended → reactivated. Isolated from D2C customers by RLS +
  a company scope on every query. A B2B order never creates a D2C
  customer (proven in acceptance: converted order has
  `customer_id` NULL).

## 2. Price lists (the precedence rule)

- A price list is for ONE company or ONE tier — never both, never
  neither (`invalid_price_list_scope`).
- List machine: draft → active → archived. An archived list
  cannot change (`price_list_archived`).
- Items: `setPriceListItem(priceListId, { variantId, priceMinor,
  moq })` — list price must be a non-negative integer in minor
  units; list MOQ must be at least 1. Upsert on
  `(price_list_id, variant_id)`.

**Effective price** (`getCompanyPrice`) — first match wins:

1. Company list item → `{ priceMinor, moq, source: "company_list" }`
2. Tier list item (the company's tier) → `{ …, source: "tier_list" }`
3. Store price → `{ priceMinor: variant.price_minor, moq: 1, source: "store_price" }`

A quote always shows which list applied and why (`priceSource`
on every quotation line).

## 3. Margin floor (applies to B2B too)

`getVariantFloor`: the higher of the active policy's margin floor,
the variant's own minimum price, and the primary offer's cost.
No policy and no minimum means the cost is the floor. No cost and
no minimum means no floor is knowable — `null`, never zero.

- A quotation line whose effective price is below the floor is
  refused: `b2b_quote_below_floor` (price + floor both named).
- A quotation with no primary supplier offer for a line is
  refused: `b2b_landed_cost_unknown` — the landed cost is unknown,
  so no honest quotation can be priced.

## 4. MOQ

**Effective MOQ** (`getEffectiveMoq`) = `max(supplier
primary-offer MOQ, company list MOQ)`, default 1 each side.

- RFQ / order below the effective MOQ is refused with the reason:
  `b2b_below_moq` ("quantity N is below the minimum order
  quantity M for variant V").
- The supplier's `supplierOffers.moq` is enforced at order time,
  not just stored as data.

## 5. RFQ → quotation → purchase order

| Step | Machine / rule |
|---|---|
| RFQ | Created with items → `submitRfq` (submitted) → `declineRfq`, or quoted |
| Quotation | `createQuotation` requires a submitted RFQ; `validUntil` must be a future date (`b2b_valid_until_past` otherwise); every line is priced from `getCompanyPrice`, floor-checked (§3), and records `unitPriceMinor`, `lineTotalMinor`, `landedCostMinor`, `floorMinor`, `priceSource`, `currency`; the RFQ moves to `quoted` |
| Quotation decision | `sendQuotation` → `acceptQuotation` / `declineQuotation` |
| Purchase order | `createPurchaseOrder` from an accepted quotation + company + store, with `paymentTerms` (default: the company's terms) |
| PO decision | `submitPurchaseOrder` → `approvePurchaseOrder` / `rejectPurchaseOrder` / `cancelPurchaseOrder`. Approval checks the credit limit (§6) |

No B2B order ships while its approval is pending.

## 6. Payment terms + credit

- Terms (`PAYMENT_TERMS`): `advance`, `net-15`, `net-30`,
  `net-45`, `net-60` (`TERM_DAYS`: 0 / 15 / 30 / 45 / 60).
- `getCompanyOutstanding`: outstanding balance + overdue flag +
  the company's credit limit.
- Approving a PO that would take outstanding over the credit
  limit is refused: `b2b_credit_limit_exceeded` (both figures
  named). Overdue terms block new POs until cleared or approved.
- An order's due date and outstanding balance are tracked per
  company; the converted order is fulfilled against the PO and
  appears in the company history with the PO marked fulfilled.

## 7. Sales agents + commissions

`b2b_sales_agents` own company accounts (`b2b_agent_companies`),
log calls/visits (`b2b_agent_activities`), and earn commission
(`b2b_commissions`) computed from realised margin, never from
revenue alone.

## 8. Wholesale fulfilment + gifting

- Wholesale fulfilment: bulk pick/pack/ship, partial shipments,
  supplier direct-ship where the `create_order` capability is
  verified; B2B orders fulfilled direct from the supplier flow
  tracking back to the company.
- Corporate gifting: a gift order is a B2B company order with
  named recipients (`mv_gift_orders`, `mv_gift_recipients`),
  priced from the company price and floor-checked per line; one
  bulk order, one invoice for the company, one fulfilment per
  recipient.

## 9. Honest limits

- Live recurring billing / live supplier fulfilment need a live
  PSP and live supplier accounts (BLOCKED_EXTERNAL).
- Commission payout execution is not built (statements only) —
  see `RELEASE_NOTES.md` wave-0064 limits.
- No B2B price is ever trusted from the client: all prices are
  server-owned and floor-checked.
