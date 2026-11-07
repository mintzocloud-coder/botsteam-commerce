// admin.mjs — the owner admin UI (Master Spec §23, Phase 2).
//
// Server-rendered pages under /admin, in the storefront app — no
// separate admin app and no new auth system (settled design): the
// owner proves the org with the SAME owner session cookie
// (owner_token) as preview, resolved by resolve_owner_session()
// against the SHA-256 hash. A missing or expired session is the
// same generic 404 as an unknown host — nothing leaks.
//
// Every read is org-scoped: the handler runs inside a transaction
// with app.org_id set (withOrgTx), so RLS confines every row to
// the session's org. Nothing here is ever public-cached, and
// nothing is invented: counts and totals come from the real
// tables, empty states say so honestly.
//
// Slice A is READ-ONLY (dashboard, stores, products, orders,
// customers, promotions). Writes (theme builder, posts, reviews)
// arrive in later slices behind the same gate.

import { escapeHtml, formatPrice } from "./render.mjs";
import { hashCartToken } from "./cart.mjs";

/** Resolve the owner session cookie to its org — or null. */
export async function resolveAdminOrg(pool, ownerToken) {
  const { rows } = await pool.query("SELECT * FROM resolve_owner_session($1)", [
    hashCartToken(ownerToken ?? ""),
  ]);
  return rows.length === 0 ? null : rows[0].org_id;
}

const ADMIN_NAV = [
  { href: "/admin", label: "Overview" },
  { href: "/admin/stores", label: "Stores" },
  { href: "/admin/products", label: "Products" },
  { href: "/admin/orders", label: "Orders" },
  { href: "/admin/customers", label: "Customers" },
  { href: "/admin/promotions", label: "Discounts" },
];

function renderAdminPage({ orgName, title, body }) {
  const nav = ADMIN_NAV.map((n) => `<a href="${n.href}">${escapeHtml(n.label)}</a>`).join(" | ");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Admin</title>
<meta name="robots" content="noindex, nofollow"></head>
<body>
<header><h1>Admin — ${escapeHtml(orgName)}</h1><nav>${nav}</nav></header>
<main><h2>${escapeHtml(title)}</h2>${body}</main>
</body>
</html>`;
}

function table(headers, rows) {
  if (rows.length === 0) return "<p>Nothing here yet.</p>";
  const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function storeFilter(stores, selected) {
  const options = [`<option value="">All stores</option>`].concat(
    stores.map(
      (s) => `<option value="${s.id}"${s.id === selected ? " selected" : ""}>${escapeHtml(s.name)}</option>`,
    ),
  );
  return `<form method="get"><label>Store <select name="store" onchange="this.form.submit()">${options.join("")}</select></label></form>`;
}

async function getStores(client) {
  const { rows } = await client.query("SELECT id, slug, name, default_currency FROM stores ORDER BY name");
  return rows;
}

async function getOrgName(client, orgId) {
  const { rows: [org] } = await client.query("SELECT name FROM organizations WHERE id = $1", [orgId]);
  return org?.name ?? "Store";
}

/** GET /admin — the overview: real counts and real order totals. */
async function dashboard(client, orgId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [counts] } = await client.query(
    `SELECT
       (SELECT COUNT(*)::int FROM stores) AS stores,
       (SELECT COUNT(*)::int FROM products p JOIN stores s ON s.id = p.store_id) AS products,
       (SELECT COUNT(*)::int FROM merchant_orders o JOIN stores s ON s.id = o.store_id) AS orders,
       (SELECT COUNT(*)::int FROM customers) AS customers,
       (SELECT COUNT(*)::int FROM promotions WHERE status = 'active') AS active_promotions`,
  );
  const { rows: revenue } = await client.query(
    `SELECT o.currency, COALESCE(SUM(o.total_minor), 0)::bigint AS revenue_minor
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id GROUP BY o.currency ORDER BY o.currency`,
  );
  // Revenue is summed PER CURRENCY — adding paise and cents
  // together would invent money, so each currency gets its own line.
  const revenueLine =
    revenue.length === 0
      ? "No orders yet."
      : revenue.map((r) => `${formatPrice(Number(r.revenue_minor), r.currency)} (${r.currency})`).join(" · ");
  const { rows: recent } = await client.query(
    `SELECT o.order_number, o.total_minor, o.currency, o.status, o.created_at, s.name AS store_name
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
      ORDER BY o.created_at DESC LIMIT 5`,
  );
  const body = `
<p>Stores: <strong>${counts.stores}</strong> · Products: <strong>${counts.products}</strong> · Orders: <strong>${counts.orders}</strong> · Customers: <strong>${counts.customers}</strong> · Active promotions: <strong>${counts.active_promotions}</strong></p>
<p>Order totals (all orders, per currency): <strong>${revenueLine}</strong></p>
<h3>Recent orders</h3>
${table(
  ["Order", "Store", "Total", "Status", "Placed"],
  recent.map((o) => [
    escapeHtml(o.order_number),
    escapeHtml(o.store_name),
    formatPrice(o.total_minor, o.currency),
    escapeHtml(o.status),
    escapeHtml(new Date(o.created_at).toISOString().slice(0, 10)),
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Overview", body }) };
}

async function storesPage(client, orgId) {
  const orgName = await getOrgName(client, orgId);
  const { rows } = await client.query(
    `SELECT s.id, s.slug, s.name, s.default_currency,
            (SELECT hostname FROM domains d WHERE d.store_id = s.id AND d.is_primary LIMIT 1) AS primary_domain,
            (SELECT COUNT(*)::int FROM products p WHERE p.store_id = s.id) AS products,
            (SELECT COUNT(*)::int FROM merchant_orders o WHERE o.store_id = s.id) AS orders
       FROM stores s ORDER BY s.name`,
  );
  const body = table(
    ["Store", "Slug", "Currency", "Primary domain", "Products", "Orders"],
    rows.map((s) => [
      `<a href="/admin/stores/${s.id}">${escapeHtml(s.name)}</a>`,
      escapeHtml(s.slug),
      escapeHtml(s.default_currency),
      escapeHtml(s.primary_domain ?? "—"),
      String(s.products),
      String(s.orders),
    ]),
  );
  return { status: 200, html: renderAdminPage({ orgName, title: "Stores", body }) };
}

async function storeDetail(client, orgId, storeId) {
  const orgName = await getOrgName(client, orgId);
  const { rows: [store] } = await client.query(
    "SELECT id, slug, name, default_currency FROM stores WHERE id = $1",
    [storeId],
  );
  if (!store) return { status: 404, html: renderAdminPage({ orgName, title: "Store not found", body: "<p>This store does not exist in your org.</p>" }) };
  const { rows: domains } = await client.query(
    "SELECT hostname, is_primary, verified_at FROM domains WHERE store_id = $1 ORDER BY is_primary DESC, hostname",
    [store.id],
  );
  const { rows: products } = await client.query(
    `SELECT p.slug, p.name, p.status, (SELECT COUNT(*)::int FROM product_variants v WHERE v.product_id = p.id) AS variants
       FROM products p WHERE p.store_id = $1 ORDER BY p.name LIMIT 20`,
    [store.id],
  );
  const { rows: orders } = await client.query(
    "SELECT order_number, total_minor, currency, status FROM merchant_orders WHERE store_id = $1 ORDER BY created_at DESC LIMIT 10",
    [store.id],
  );
  const body = `
<p>Slug: ${escapeHtml(store.slug)} · Currency: ${escapeHtml(store.default_currency)}</p>
<h3>Domains</h3>
${table(
  ["Hostname", "Primary", "Verified"],
  domains.map((d) => [escapeHtml(d.hostname), d.is_primary ? "yes" : "no", d.verified_at ? "yes" : "no"]),
)}
<h3>Products</h3>
${table(
  ["Product", "Status", "Variants"],
  products.map((p) => [escapeHtml(p.name), escapeHtml(p.status), String(p.variants)]),
)}
<h3>Recent orders</h3>
${table(
  ["Order", "Total", "Status"],
  orders.map((o) => [escapeHtml(o.order_number), formatPrice(o.total_minor, o.currency), escapeHtml(o.status)]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: store.name, body }) };
}

async function productsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const status = url.searchParams.get("status") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND p.store_id = $${args.length}`;
  }
  if (status === "active" || status === "draft") {
    args.push(status);
    where += ` AND p.status = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT p.slug, p.name, p.status, s.name AS store_name,
            (SELECT COUNT(*)::int FROM product_variants v WHERE v.product_id = p.id) AS variants,
            (SELECT MIN(price_minor) FROM product_variants v WHERE v.product_id = p.id) AS min_price,
            s.default_currency AS currency
       FROM products p JOIN stores s ON s.id = p.store_id
      WHERE 1 = 1${where} ORDER BY s.name, p.name LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Product", "Store", "Status", "Variants", "From"],
  rows.map((p) => [
    escapeHtml(p.name),
    escapeHtml(p.store_name),
    escapeHtml(p.status),
    String(p.variants),
    p.min_price === null ? "—" : formatPrice(p.min_price, p.currency),
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Products", body }) };
}

async function ordersPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND o.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT o.order_number, o.total_minor, o.currency, o.status, o.created_at, s.name AS store_name, c.email AS customer_email
       FROM merchant_orders o JOIN stores s ON s.id = o.store_id
       LEFT JOIN customers c ON c.id = o.customer_id
      WHERE 1 = 1${where} ORDER BY o.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Order", "Store", "Customer", "Total", "Status", "Placed"],
  rows.map((o) => [
    escapeHtml(o.order_number),
    escapeHtml(o.store_name),
    escapeHtml(o.customer_email ?? "—"),
    formatPrice(o.total_minor, o.currency),
    escapeHtml(o.status),
    escapeHtml(new Date(o.created_at).toISOString().slice(0, 10)),
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Orders", body }) };
}

async function customersPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND o.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT c.name, c.email,
            (SELECT COUNT(*)::int FROM merchant_orders o WHERE o.customer_id = c.id${where}) AS orders
       FROM customers c ORDER BY c.email LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Customer", "Email", "Orders"],
  rows.map((c) => [escapeHtml(c.name ?? "—"), escapeHtml(c.email), String(c.orders)]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Customers", body }) };
}

async function promotionsPage(client, orgId, url) {
  const orgName = await getOrgName(client, orgId);
  const stores = await getStores(client);
  const storeId = url.searchParams.get("store") || "";
  const args = [];
  let where = "";
  if (storeId) {
    args.push(storeId);
    where += ` AND p.store_id = $${args.length}`;
  }
  const { rows } = await client.query(
    `SELECT p.code, p.name, p.kind, p.status, p.starts_at, p.ends_at, s.name AS store_name
       FROM promotions p JOIN stores s ON s.id = p.store_id
      WHERE 1 = 1${where} ORDER BY s.name, p.created_at DESC LIMIT 100`,
    args,
  );
  const body = `${storeFilter(stores, storeId)}
${table(
  ["Code", "Name", "Kind", "Status", "Store", "Window"],
  rows.map((p) => [
    escapeHtml(p.code ?? "(automatic)"),
    escapeHtml(p.name),
    escapeHtml(p.kind),
    escapeHtml(p.status),
    escapeHtml(p.store_name),
    `${p.starts_at ? new Date(p.starts_at).toISOString().slice(0, 10) : "—"} → ${p.ends_at ? new Date(p.ends_at).toISOString().slice(0, 10) : "—"}`,
  ]),
)}`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Discounts", body }) };
}

/**
 * Handle one admin request. The caller has already proved the org
 * (owner session cookie) and opened an org-scoped transaction.
 * GET only in slice A — POSTs arrive with the write slices, and
 * anything else is the same generic 404 as a missing session.
 */
export async function handleAdmin(client, orgId, req, url) {
  if (req.method !== "GET") return { status: 404, html: "<h1>Not found</h1>" };
  if (url.pathname === "/admin") return dashboard(client, orgId);
  if (url.pathname === "/admin/stores") return storesPage(client, orgId);
  const storeMatch = /^\/admin\/stores\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
  if (storeMatch) return storeDetail(client, orgId, storeMatch[1]);
  if (url.pathname === "/admin/products") return productsPage(client, orgId, url);
  if (url.pathname === "/admin/orders") return ordersPage(client, orgId, url);
  if (url.pathname === "/admin/customers") return customersPage(client, orgId, url);
  if (url.pathname === "/admin/promotions") return promotionsPage(client, orgId, url);
  const orgName = await getOrgName(client, orgId);
  return { status: 404, html: renderAdminPage({ orgName, title: "Not found", body: "<p>This admin page does not exist.</p>" }) };
}
