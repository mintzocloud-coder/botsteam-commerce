// Real-HTTP tests for the Wave 0074 admin surface: shipments list
// + record-tracking / record-event POSTs, NDR queue + contact /
// resolve POSTs, and RBAC enforcement on all four writes.
//
//   TEST_DATABASE_URL=<redacted>
// Test files run serially because every file resets the same disposable database.
// DO NOT run concurrently with other DB-backed suites: setupTestDb drops every table.
import test from "node:test";
import { createCsrfToken } from "./csrf.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { createStorefrontServer } from "./server.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "../../../packages/commerce-core/src/db-setup.mjs";
import { sha256Hex } from "../../api/src/auth.mjs";
import { openNdrCase } from "../../../packages/commerce-core/src/ndr.mjs";

process.env.CSRF_SECRET = process.env.CSRF_SECRET ?? "shipments-admin-test-secret";

let ctx;
let storefront;
let port;
const HOST = "wave-0074.example.test";
let orgId;
let ownerToken;
let memberToken;
let memberId;
let member2Token;
let storeId;
let customerId;
let orderId;
let orderNumber;
let fulfillmentId;
let fulfillment2Id;
let ndrCaseId;

const jar = {};
function request({ method = "GET", path, extraCookie, body }) {
  const cookies = { ...jar };
  if (extraCookie) {
    const [k, v] = extraCookie.split("=", 2);
    cookies[k] = v;
  }
  const headers = { host: HOST };
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  if (cookieHeader) headers.cookie = cookieHeader;
  let payload;
  if (method === "POST" && cookies.owner_token) {
    const params = new URLSearchParams(body ?? "");
    params.set("csrf_token", createCsrfToken(cookies.owner_token, process.env.CSRF_SECRET));
    body = Object.fromEntries(params.entries());
  }
  if (body) {
    payload = new URLSearchParams(body).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        for (const set of res.headers["set-cookie"] ?? []) {
          const [pair] = set.split(";");
          const [k, v] = pair.split("=", 2);
          jar[k] = v;
        }
        resolve({ status: res.statusCode, body: data, headers: res.headers, location: res.headers.location });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const asOwner = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${ownerToken}` });
const asMember = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${memberToken}` });
const asMember2 = (path, method = "GET", body = null) => request({ method, path, body, extraCookie: `owner_token=${member2Token}` });

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
  storefront = createStorefrontServer(ctx.app);
  port = await storefront.listen(0);
  orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, "wave-0074-org", "Wave 0074 Org"]);
    const { rows: [brand] } = await c.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, 'wave-0074-brand', 'Wave 0074 Brand') RETURNING id", [orgId]);
    const { rows: [store] } = await c.query(
      "INSERT INTO stores (org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, 'USD', 'US') RETURNING id",
      [orgId, brand.id, "wave-0074-store", "Wave 0074 Store"],
    );
    storeId = store.id;
    const { rows: [customer] } = await c.query(
      "INSERT INTO customers (org_id, email, name, status) VALUES ($1, $2, $3, 'active') RETURNING id",
      [orgId, "ship-buyer@example.test", "Ship Buyer"],
    );
    customerId = customer.id;
    const cartId = randomUUID();
    await c.query(
      "INSERT INTO carts (id, store_id, session_token_hash, currency, expires_at) VALUES ($1, $2, $3, 'USD', now() + interval '1 day')",
      [cartId, storeId, tokenHash(`ship-admin-cart-${cartId}`)],
    );
    const checkoutId = randomUUID();
    await c.query(
      "INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')",
      [checkoutId, cartId],
    );
    const { rows: [seq] } = await c.query("SELECT nextval('order_number_seq') AS n");
    orderNumber = `ORD-${String(seq.n).padStart(6, "0")}`;
    const { rows: [order] } = await c.query(
      "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, currency, customer_id) VALUES ($1, $2, $3, $4, 'USD', $5) RETURNING id",
      [randomUUID(), storeId, checkoutId, orderNumber, customerId],
    );
    orderId = order.id;
    const { rows: [supplier] } = await c.query(
      "INSERT INTO suppliers (org_id, name, adapter, status) VALUES ($1, $2, 'test', 'active') RETURNING id",
      [orgId, "Ship Supplier"],
    );
    const { rows: [purchase] } = await c.query(
      "INSERT INTO supplier_purchases (order_id, supplier_id, cost_minor, currency) VALUES ($1, $2, 500, 'USD') RETURNING id",
      [orderId, supplier.id],
    );
    const { rows: [f] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
      [orderId, purchase.id],
    );
    fulfillmentId = f.id;
    const { rows: [f2] } = await c.query(
      "INSERT INTO fulfillments (order_id, supplier_purchase_id, status) VALUES ($1, $2, 'pending') RETURNING id",
      [orderId, purchase.id],
    );
    fulfillment2Id = f2.id;
    // An open NDR case on the first fulfilment (engine-seeded).
    const opened = await openNdrCase(c, orgId, { fulfillmentId, reason: "customer_unavailable", carrierReason: null });
    ndrCaseId = opened.case.id;

    const { rows: [owner] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner') RETURNING id",
      [orgId, randomUUID()],
    );
    ownerToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, owner.id, sha256Hex(ownerToken)],
    );
    const { rows: [member] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    memberId = member.id;
    memberToken = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member.id, sha256Hex(memberToken)],
    );
    const { rows: [member2] } = await c.query(
      "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'member') RETURNING id",
      [orgId, randomUUID()],
    );
    member2Token = randomUUID();
    await c.query(
      "INSERT INTO owner_sessions (org_id, member_id, session_token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      [orgId, member2.id, sha256Hex(member2Token)],
    );
  });
});

test.after(async () => {
  if (storefront) await storefront.close();
  if (ctx) await teardownTestDb(ctx);
});

async function ndrCase() {
  return asOrg(ctx.app, orgId, async (c) => {
    const { rows: [row] } = await c.query("SELECT status, attempt_count FROM shipment_ndr_cases WHERE id = $1", [ndrCaseId]);
    return row;
  });
}

test("shipments admin: list + NDR queue pages render for the owner", { skip: !hasDb && skipReason }, async () => {
  const list = await asOwner("/admin/shipments");
  assert.equal(list.status, 200, "shipments list renders");
  assert.ok(list.body.includes("Shipments"), "shipments heading");
  assert.ok(list.body.includes(orderNumber), "the order shows in the list");
  assert.ok(list.body.includes("Shipments</a>") || list.body.includes("/admin/shipments"), "nav links the shipments page");
  const queue = await asOwner("/admin/shipments/ndr");
  assert.equal(queue.status, 200, "NDR queue renders");
  assert.ok(queue.body.includes("NDR queue"), "NDR heading");
  assert.ok(queue.body.includes("Customer unavailable"), "the open case reason shows");
  assert.ok(queue.body.includes("ndr_raised"), "the open case status shows");
});

test("shipments admin: owner records a tracking number; tracking_id_shared is queued, never claimed sent", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner(`/admin/shipments/${fulfillmentId}/tracking`, "POST", { tracking_number: "TRACK-ADMIN-1", carrier: "test" });
  assert.equal(res.status, 303, "record tracking redirects");
  assert.equal(res.location, "/admin/shipments");
  const row = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [f] } = await c.query("SELECT tracking_number, carrier, status FROM fulfillments WHERE id = $1", [fulfillmentId]);
    return f;
  });
  assert.equal(row.tracking_number, "TRACK-ADMIN-1");
  assert.equal(row.carrier, "test");
  assert.equal(row.status, "packed");
  const queued = await asOrg(ctx.app, orgId, async (c) => {
    const { rows } = await c.query("SELECT template, channel FROM notifications WHERE org_id = $1 AND template = 'tracking_id_shared'", [orgId]);
    return rows;
  });
  assert.equal(queued.length, 1, "one tracking_id_shared message queued");
  assert.equal(queued[0].channel, "email", "no opted-in phone, so email fallback");
  const list = await asOwner("/admin/shipments");
  assert.ok(list.body.includes("TRACK-ADMIN-1"), "the list now shows the tracking number");
  assert.ok(list.body.includes("Customer unavailable"), "the open NDR case is flagged on the shipment");
});

test("shipments admin: owner records a manual event; the timeline shows it", { skip: !hasDb && skipReason }, async () => {
  const res = await asOwner(`/admin/shipments/${fulfillmentId}/events`, "POST", {
    event_type: "picked_up", location: "Surat", carrier_event_id: "admin-evt-1", ndr_reason: "",
  });
  assert.equal(res.status, 303, "record event redirects");
  const list = await asOwner("/admin/shipments");
  assert.ok(list.body.includes("picked_up"), "the timeline shows the recorded event");
  assert.ok(list.body.includes("Surat"), "the event location shows");
});

test("shipments admin: NDR contact increments attempt_count; resolve moves the case", { skip: !hasDb && skipReason }, async () => {
  const contact = await asOwner(`/admin/shipments/ndr/${ndrCaseId}/contact`, "POST", {});
  assert.equal(contact.status, 303, "contact redirects");
  assert.equal(contact.location, "/admin/shipments/ndr");
  const afterContact = await ndrCase();
  assert.equal(afterContact.attempt_count, 1, "attempt_count incremented");
  assert.equal(afterContact.status, "customer_contacted");
  const resolved = await asOwner(`/admin/shipments/ndr/${ndrCaseId}/resolve`, "POST", { action: "rescheduled", note: "customer asked for tomorrow" });
  assert.equal(resolved.status, 303, "resolve redirects");
  const afterResolve = await ndrCase();
  assert.equal(afterResolve.status, "rescheduled");
  const queue = await asOwner("/admin/shipments/ndr");
  assert.ok(queue.body.includes("rescheduled"), "the queue shows the resolved status");
});

test("shipments admin: RBAC — an unprivileged member gets 403 on guarded GETs and POSTs, the owner passes", { skip: !hasDb && skipReason }, async () => {
  // member2 has no roles at all.
  const deniedGet = await asMember2("/admin/shipments");
  assert.equal(deniedGet.status, 403, "member without the permission cannot read the shipments list");
  const deniedNdrGet = await asMember2("/admin/shipments/ndr");
  assert.equal(deniedNdrGet.status, 403, "member without the permission cannot read the NDR queue");
  const denied = [
    await asMember2(`/admin/shipments/${fulfillment2Id}/tracking`, "POST", { tracking_number: "TRACK-NO", carrier: "test" }),
    await asMember2(`/admin/shipments/${fulfillment2Id}/events`, "POST", { event_type: "picked_up", carrier_event_id: "x" }),
    await asMember2(`/admin/shipments/ndr/${ndrCaseId}/contact`, "POST", {}),
    await asMember2(`/admin/shipments/ndr/${ndrCaseId}/resolve`, "POST", { action: "rescheduled" }),
  ];
  for (const res of denied) assert.equal(res.status, 403, "unprivileged member is refused on every guarded write");
  const untouched = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [f] } = await c.query("SELECT tracking_number FROM fulfillments WHERE id = $1", [fulfillment2Id]);
    return f;
  });
  assert.equal(untouched.tracking_number, null, "the refused write recorded nothing");
});

test("shipments admin: owner grants shipments.track.manage and the member then passes the guard", { skip: !hasDb && skipReason }, async () => {
  const created = await asOwner("/admin/roles", "POST", { name: "Shipment operator", description: "records tracking" });
  assert.equal(created.status, 303, "role creation redirects");
  const roleId = await asOrg(ctx.app, orgId, async (c) => {
    const { rows: [r] } = await c.query("SELECT id FROM owner_roles WHERE org_id = $1 AND name = 'Shipment operator'", [orgId]);
    return r.id;
  });
  const granted = await asOwner(`/admin/roles/${roleId}/permissions`, "POST", { permission: "shipments.track.manage" });
  assert.equal(granted.status, 303, "grant redirects");
  const assigned = await asOwner(`/admin/roles/${roleId}/assign`, "POST", { member_id: memberId });
  assert.equal(assigned.status, 303, "assign redirects");
  const allowed = await asMember(`/admin/shipments/${fulfillment2Id}/tracking`, "POST", { tracking_number: "TRACK-MEMBER-1", carrier: "test" });
  assert.equal(allowed.status, 303, "member with the granted role passes the guard");
  assert.equal(allowed.location, "/admin/shipments");
  const memberPage = await asMember("/admin/shipments");
  assert.equal(memberPage.status, 200, "member with the permission can read the list");
  // The member has track.manage but NOT ndr.manage: the NDR queue still refuses them.
  const ndrDenied = await asMember("/admin/shipments/ndr");
  assert.equal(ndrDenied.status, 403, "track.manage does not open the NDR queue");
});
