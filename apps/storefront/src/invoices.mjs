// @botsteam-commerce/storefront — invoices (Phase 6 workstream B).
//
// An invoice is a legal snapshot, not a live view. The first view
// issues it (idempotent: one invoice per order, the number never
// changes); the amounts are copied from the order at issue time and
// never change afterwards. The number comes from the global
// invoice_number_seq: INV-000001, INV-000002, … — unique across the
// whole system. A void is the only move after issue, through the
// seeded machine pair issued -> voided.
//
// No AI is involved: the numbers come from the order row and its
// priced components only. The tax line shows the tax rule for the
// ORDER'S country — VAT, GST, sales tax, whatever the rule names —
// plus the destination country, so a worldwide invoice never
// speaks GST-only language. No tax registration number is shown,
// because no merchant in this system carries one yet — an invoice
// must never invent one (a GSTIN / VAT number is a separate
// owner-supplied field when the owner wants it printed).

import { escapeHtml, formatPrice } from "./render.mjs";

/** The invoice for an order, issuing it on first view — or null when there is no such order in this store. */
export async function getOrCreateInvoice(client, orgId, storeId, orderId) {
  const { rows: [order] } = await client.query(
    `SELECT id, order_number, total_minor, freight_minor, tax_minor, discount_minor, currency, price_quote_id
       FROM merchant_orders WHERE id = $1 AND store_id = $2`,
    [orderId, storeId],
  );
  if (!order) return null;
  const { rows: [existing] } = await client.query(
    "SELECT id, invoice_number, status, total_minor, currency FROM invoices WHERE order_id = $1",
    [orderId],
  );
  if (existing) return existing;
  const { rows: [quote] } = await client.query(
    `SELECT q.country AS tax_country, tr.name AS tax_name, tr.rate_bps AS tax_rate_bps
       FROM checkout_price_quotes q LEFT JOIN tax_rules tr ON tr.id = q.tax_rule_id
      WHERE q.id = $1`,
    [order.price_quote_id],
  );
  const subtotal = order.total_minor - order.freight_minor - order.tax_minor + order.discount_minor;
  try {
    const { rows: [row] } = await client.query(
      `INSERT INTO invoices (org_id, store_id, order_id, invoice_number, status, subtotal_minor, freight_minor, tax_minor, discount_minor, total_minor, currency, tax_rule_name, tax_rate_bps, tax_country, issued_at)
       VALUES ($1, $2, $3, 'INV-' || LPAD(nextval('invoice_number_seq')::text, 6, '0'), 'issued', $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       RETURNING id, invoice_number, status, total_minor, currency`,
      [orgId, storeId, orderId, subtotal, order.freight_minor, order.tax_minor, order.discount_minor, order.total_minor, order.currency, quote?.tax_name ?? null, quote?.tax_rate_bps ?? null, quote?.tax_country ?? null],
    );
    return row;
  } catch (err) {
    // A second first-view raced us: the UNIQUE on order_id fired, so
    // the other view's invoice is the invoice. Never a second number.
    if (err?.code === "23505") {
      const { rows: [row] } = await client.query(
        "SELECT id, invoice_number, status, total_minor, currency FROM invoices WHERE order_id = $1",
        [orderId],
      );
      return row ?? null;
    }
    throw err;
  }
}

/** Everything the invoice page needs: invoice + order + lines + customer + store name. */
export async function getInvoiceDetail(client, invoiceId) {
  const { rows: [invoice] } = await client.query(
    `SELECT i.*, o.order_number, o.status AS order_status, o.created_at AS order_created_at,
            s.name AS store_name, c.name AS customer_name, c.email AS customer_email
       FROM invoices i
       JOIN merchant_orders o ON o.id = i.order_id
       JOIN stores s ON s.id = i.store_id
       LEFT JOIN customers c ON c.id = o.customer_id
      WHERE i.id = $1`,
    [invoiceId],
  );
  if (!invoice) return null;
  const { rows: lines } = await client.query(
    `SELECT mol.quantity, mol.unit_price_minor, mol.currency,
            mol.unit_price_minor * mol.quantity AS line_total_minor,
            v.sku, p.name AS product_name
       FROM merchant_order_lines mol
       JOIN product_variants v ON v.id = mol.variant_id
       JOIN products p ON p.id = v.product_id
      WHERE mol.order_id = $1 ORDER BY mol.created_at ASC`,
    [invoice.order_id],
  );
  return { invoice, lines };
}

/**
 * Void an invoice. Returns the invoice, or null when the edge does
 * not exist (already voided) or the invoice is not this org's.
 */
export async function voidInvoice(client, invoiceId) {
  const { rows: [invoice] } = await client.query("SELECT id, status FROM invoices WHERE id = $1", [invoiceId]);
  if (!invoice) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'invoices' AND from_status IS NOT DISTINCT FROM $1 AND to_status = 'voided'",
    [invoice.status],
  );
  if (!edge) return null;
  const { rows: [row] } = await client.query(
    "UPDATE invoices SET status = 'voided', updated_at = now() WHERE id = $1 RETURNING id, invoice_number, status",
    [invoiceId],
  );
  return row;
}

/** A standalone printable invoice document (not the storefront shell). `extra` is optional HTML inserted before </body> (the admin void form). */
export function renderInvoiceHtml({ invoice, lines, extra = "" }) {
  const voided = invoice.status === "voided";
  const taxLabel = invoice.tax_rule_name
    ? `${invoice.tax_rule_name}${invoice.tax_rate_bps !== null ? ` (${(invoice.tax_rate_bps / 100).toFixed(2)}%)` : ""}`
    : "Tax";
  const lineRows = lines
    .map(
      (l) => `<tr><td>${escapeHtml(l.product_name)} (${escapeHtml(l.sku)})</td><td>${l.quantity}</td><td>${escapeHtml(formatPrice(l.unit_price_minor, l.currency))}</td><td>${escapeHtml(formatPrice(l.line_total_minor, l.currency))}</td></tr>`,
    )
    .join("\n");
  const date = new Date(invoice.issued_at).toISOString().slice(0, 10);
  const orderDate = new Date(invoice.order_created_at).toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Invoice ${escapeHtml(invoice.invoice_number)} — ${escapeHtml(invoice.store_name)}</title>
<style>body{font-family:sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem}table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #ccc;padding:.4rem;text-align:left}td:last-child,th:last-child{text-align:right}.void{color:#a00;border:2px solid #a00;padding:.5rem;text-align:center}</style></head>
<body>
<h1>${escapeHtml(invoice.store_name)}</h1>
${voided ? `<p class="void"><strong>VOIDED</strong> — this invoice was voided and is no longer valid.</p>` : ""}
<h2>Invoice ${escapeHtml(invoice.invoice_number)}</h2>
<p>Issued: ${escapeHtml(date)} &middot; Order: ${escapeHtml(invoice.order_number)} (${escapeHtml(orderDate)}) &middot; Order status: ${escapeHtml(invoice.order_status)}${invoice.tax_country ? ` &middot; Destination: ${escapeHtml(invoice.tax_country)}` : ""}</p>
<p>Bill to: ${escapeHtml(invoice.customer_name ?? "Customer")}${invoice.customer_email ? ` &lt;${escapeHtml(invoice.customer_email)}&gt;` : ""}</p>
<table><thead><tr><th>Item</th><th>Qty</th><th>Unit price</th><th>Total</th></tr></thead>
<tbody>${lineRows}</tbody></table>
<table>
<tr><td>Subtotal</td><td>${escapeHtml(formatPrice(invoice.subtotal_minor, invoice.currency))}</td></tr>
<tr><td>Shipping</td><td>${escapeHtml(formatPrice(invoice.freight_minor, invoice.currency))}</td></tr>
<tr><td>${escapeHtml(taxLabel)}</td><td>${escapeHtml(formatPrice(invoice.tax_minor, invoice.currency))}</td></tr>
${invoice.discount_minor > 0 ? `<tr><td>Discount</td><td>−${escapeHtml(formatPrice(invoice.discount_minor, invoice.currency))}</td></tr>` : ""}
<tr><td><strong>Total (${escapeHtml(invoice.currency)})</strong></td><td><strong>${escapeHtml(formatPrice(invoice.total_minor, invoice.currency))}</strong></td></tr>
</table>
<p>Generated from order ${escapeHtml(invoice.order_number)} — amounts are exactly as recorded on the order.</p>
${extra}
</body></html>`;
}
