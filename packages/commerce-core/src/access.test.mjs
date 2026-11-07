import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  customers,
  carts,
  merchantOrders,
  customerInsertSchema,
  customerSessionInsertSchema,
  cartInsertSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-07. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TABLES = ["customers", "customer_addresses", "customer_sessions", "owner_roles", "role_permissions", "role_assignments"];
const EXPECTED_COLUMNS = {
  customers: ["id", "org_id", "email", "name", "phone", "status", "created_at", "updated_at"],
  customer_addresses: ["id", "customer_id", "label", "line1", "line2", "city", "state", "postal_code", "country", "is_default", "created_at", "updated_at"],
  customer_sessions: ["id", "org_id", "customer_id", "store_id", "session_token_hash", "expires_at", "last_seen_at", "created_at"],
  owner_roles: ["id", "org_id", "name", "description", "created_at", "updated_at"],
  role_permissions: ["id", "role_id", "permission", "created_at"],
  role_assignments: ["id", "role_id", "member_id", "created_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

function tokenHash(seed) {
  return createHash("sha256").update(seed).digest("hex");
}

async function insertOrgWithStore(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const brandId = randomUUID();
  await client.query("INSERT INTO brands (id, org_id, slug, name) VALUES ($1, $2, $3, $4)", [brandId, orgId, `${slug}-brand`, `${slug} Brand`]);
  const storeId = randomUUID();
  await client.query(
    "INSERT INTO stores (id, org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [storeId, orgId, brandId, `${slug}-store`, `${slug} Store`, "USD", "US"],
  );
  return { brandId, storeId };
}

async function insertMember(client, orgId, role) {
  const { rows: [m] } = await client.query(
    "INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, $3) RETURNING id",
    [orgId, randomUUID(), role],
  );
  return m.id;
}

async function insertCustomer(client, orgId, email) {
  const { rows: [c] } = await client.query(
    "INSERT INTO customers (org_id, email, name) VALUES ($1, $2, $3) RETURNING id",
    [orgId, email, email.split("@")[0]],
  );
  return c.id;
}

test("p1-07: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 6, "all 6 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
  // The customer link is now a real FK column on carts and orders.
  const linked = await ctx.app.query(
    "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('carts', 'merchant_orders') AND column_name = 'customer_id'",
  );
  assert.equal(linked.rows.length, 2, "carts + merchant_orders both carry customer_id");
  for (const row of linked.rows) assert.equal(row.data_type, "uuid");
});

test("p1-07: RLS is enabled on all 6 tables and forced on 5 (sessions deliberately not forced)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    if (row.relname === "customer_sessions") {
      // By design: the SECURITY DEFINER session resolver needs the
      // owner bypass (FORCE would make even the owner subject to RLS).
      // The app role is still fully RLS-enforced — see the isolation test.
      assert.equal(row.relforcerowsecurity, false, "customer_sessions is enabled but NOT forced by design");
      continue;
    }
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-07: one org_isolation policy per table + permission/session functions exist", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 6, "org_isolation policy on every table");
  const fn = await ctx.app.query("SELECT proname FROM pg_proc WHERE proname IN ('has_permission', 'resolve_customer_session')");
  assert.equal(fn.rows.length, 2, "authorization primitives exist");
});

test("p1-07: customers + addresses — one default address, email unique per org", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await asOrg(ctx.app, orgA, (c) => insertOrgWithStore(c, orgA, "addr-a"));
  await asOrg(ctx.app, orgB, (c) => insertOrgWithStore(c, orgB, "addr-b"));
  const custA = await asOrg(ctx.app, orgA, (c) => insertCustomer(c, orgA, "a@example.com"));
  await asOrg(ctx.app, orgA, async (client) => {
    await client.query(
      "INSERT INTO customer_addresses (customer_id, label, line1, city, country, is_default) VALUES ($1, 'home', '1 Main St', 'Surat', 'IN', true)",
      [custA],
    );
    await client.query(
      "INSERT INTO customer_addresses (customer_id, label, line1, city, country) VALUES ($1, 'work', '2 Market Rd', 'Surat', 'IN')",
      [custA],
    );
  });
  // Each failing statement needs its own transaction (a failed
  // statement aborts the whole transaction).
  await asOrg(ctx.app, orgA, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO customer_addresses (customer_id, label, line1, city, country, is_default) VALUES ($1, 'work', '2 Market Rd', 'Surat', 'IN', true)",
        [custA],
      ),
      /duplicate key/,
      "second default address must fail",
    );
  });
  await asOrg(ctx.app, orgA, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO customers (org_id, email) VALUES ($1, 'a@example.com')", [orgA]),
      /duplicate key/,
      "same email twice in one org must fail",
    );
  });
  // Same email in another org is fine.
  const custB = await asOrg(ctx.app, orgB, (c) => insertCustomer(c, orgB, "a@example.com"));
  assert.notEqual(custB, custA);
  // Drizzle typed read.
  const db = createDrizzle(ctx.app);
  const read = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgA}, true)`);
    return tx.select().from(customers).where(sql`id = ${custA}`);
  });
  assert.equal(read.length, 1);
  assert.equal(read[0].email, "a@example.com");
});

test("p1-07: customer sessions — resolve works while live, NULL once expired", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await asOrg(ctx.app, orgId, (c) => insertOrgWithStore(c, orgId, "sess"));
  const custId = await asOrg(ctx.app, orgId, (c) => insertCustomer(c, orgId, "s@example.com"));
  const hash = tokenHash("session-1");
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query(
      "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
      [orgId, custId, storeId, hash],
    );
  });
  const live = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT * FROM resolve_customer_session($1)", [hash]);
    return rows;
  });
  assert.equal(live.length, 1, "live session resolves");
  assert.equal(live[0].customer_id, custId);
  assert.equal(live[0].org_id, orgId);
  assert.equal(live[0].store_id, storeId);
  // The real call path: the API resolves the token BEFORE it knows the
  // org, so the function must work with app.org_id unset (SECURITY
  // DEFINER) — the token hash itself is the credential.
  const noOrg = await asOrg(ctx.app, null, async (client) => {
    const { rows } = await client.query("SELECT * FROM resolve_customer_session($1)", [hash]);
    return rows;
  });
  assert.equal(noOrg.length, 1, "session resolves even without an org set");
  assert.equal(noOrg[0].customer_id, custId);
  // Unknown token resolves to nothing.
  const unknown = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT * FROM resolve_customer_session($1)", [tokenHash("nope")]);
    return rows;
  });
  assert.equal(unknown.length, 0, "unknown token resolves to nothing");
  // Expire the session; it must stop resolving.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("UPDATE customer_sessions SET expires_at = now() - interval '1 minute' WHERE session_token_hash = $1", [hash]);
  });
  const expired = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT * FROM resolve_customer_session($1)", [hash]);
    return rows;
  });
  assert.equal(expired.length, 0, "expired session resolves to nothing");
  // Revocation is DELETE.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("DELETE FROM customer_sessions WHERE session_token_hash = $1", [hash]);
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM customer_sessions");
    assert.equal(rows[0].n, 0, "session revoked by delete");
  });
});

test("p1-07: has_permission — owners can do everything, staff only what their role grants", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrgWithStore(c, orgId, "perm"));
  const ownerId = await asOrg(ctx.app, orgId, (c) => insertMember(c, orgId, "owner"));
  const staffId = await asOrg(ctx.app, orgId, (c) => insertMember(c, orgId, "member"));
  const bareId = await asOrg(ctx.app, orgId, (c) => insertMember(c, orgId, "viewer"));
  const roleId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO owner_roles (id, org_id, name) VALUES ($1, $2, 'ops')", [roleId, orgId]);
    await client.query("INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'orders.read'), ($1, 'orders.refund')", [roleId]);
    await client.query("INSERT INTO role_assignments (role_id, member_id) VALUES ($1, $2)", [roleId, staffId]);
  });
  const check = (memberId, permission) =>
    asOrg(ctx.app, orgId, async (client) => {
      const { rows } = await client.query("SELECT has_permission($1, $2) AS ok", [memberId, permission]);
      return rows[0].ok;
    });
  assert.equal(await check(ownerId, "orders.read"), true, "owner can read orders");
  assert.equal(await check(ownerId, "ledger.write"), true, "owner can do anything, even unlisted permissions");
  assert.equal(await check(staffId, "orders.read"), true, "staff with the role can read orders");
  assert.equal(await check(staffId, "orders.refund"), true, "staff with the role can refund");
  assert.equal(await check(staffId, "ledger.read"), false, "staff cannot read the ledger without the grant");
  assert.equal(await check(bareId, "orders.read"), false, "member with no role cannot read orders");
  assert.equal(await check(randomUUID(), "orders.read"), false, "unknown member has no permissions");
});

test("p1-07: customer link — carts and orders carry the customer; deleting the customer anonymizes them", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await asOrg(ctx.app, orgId, (c) => insertOrgWithStore(c, orgId, "link"));
  const custId = await asOrg(ctx.app, orgId, (c) => insertCustomer(c, orgId, "link@example.com"));
  const cartId = randomUUID();
  const checkoutId = randomUUID();
  const orderId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query(
      "INSERT INTO carts (id, store_id, session_token_hash, customer_id, currency, expires_at) VALUES ($1, $2, $3, $4, 'USD', now() + interval '1 day')",
      [cartId, storeId, tokenHash("link-cart"), custId],
    );
    await client.query("INSERT INTO checkout_sessions (id, cart_id, currency, expires_at) VALUES ($1, $2, 'USD', now() + interval '1 hour')", [
      checkoutId, cartId,
    ]);
    await client.query(
      "INSERT INTO merchant_orders (id, store_id, checkout_id, order_number, customer_id, currency) VALUES ($1, $2, $3, 'ORD-LINK', $4, 'USD')",
      [orderId, storeId, checkoutId, custId],
    );
  });
  const db = createDrizzle(ctx.app);
  const read = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    const [cart] = await tx.select().from(carts).where(sql`id = ${cartId}`);
    const [order] = await tx.select().from(merchantOrders).where(sql`id = ${orderId}`);
    return { cart, order };
  });
  assert.equal(read.cart.customerId, custId);
  assert.equal(read.order.customerId, custId);
  // Deleting the customer keeps the history but clears the link.
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("DELETE FROM customers WHERE id = $1", [custId]);
    const { rows: [cart] } = await client.query("SELECT customer_id FROM carts WHERE id = $1", [cartId]);
    const { rows: [order] } = await client.query("SELECT customer_id FROM merchant_orders WHERE id = $1", [orderId]);
    assert.equal(cart.customer_id, null, "cart keeps its row, customer link cleared");
    assert.equal(order.customer_id, null, "order keeps its row, customer link cleared");
  });
});

test("p1-07: role uniqueness — duplicate role names, permissions, and assignments fail", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, (c) => insertOrgWithStore(c, orgId, "uniq"));
  const memberId = await asOrg(ctx.app, orgId, (c) => insertMember(c, orgId, "member"));
  const roleId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await client.query("INSERT INTO owner_roles (id, org_id, name) VALUES ($1, $2, 'ops')", [roleId, orgId]);
    await client.query("INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'orders.read')", [roleId]);
    await client.query("INSERT INTO role_assignments (role_id, member_id) VALUES ($1, $2)", [roleId, memberId]);
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO owner_roles (org_id, name) VALUES ($1, 'ops')", [orgId]),
      /duplicate key/,
      "duplicate role name in one org must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'orders.read')", [roleId]),
      /duplicate key/,
      "same permission twice on a role must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO role_assignments (role_id, member_id) VALUES ($1, $2)", [roleId, memberId]),
      /duplicate key/,
      "same assignment twice must fail",
    );
  });
});

test("p1-07: session org must match the customer org (trigger)", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  const { storeId } = await asOrg(ctx.app, orgA, (c) => insertOrgWithStore(c, orgA, "orgmatch-a"));
  await asOrg(ctx.app, orgB, (c) => insertOrgWithStore(c, orgB, "orgmatch-b"));
  const custA = await asOrg(ctx.app, orgA, (c) => insertCustomer(c, orgA, "match@example.com"));
  await asOrg(ctx.app, orgA, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
        [orgB, custA, storeId, tokenHash("mismatch")],
      ),
      /must match the customer org/,
      "session for orgA's customer under orgB must fail",
    );
  });
});

test("p1-07: RLS isolation — each org sees only its own customers, roles, and sessions", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "acc-a"], [orgB, "acc-b"]]) {
    const { storeId } = await asOrg(ctx.app, orgId, (c) => insertOrgWithStore(c, orgId, slug));
    const custId = await asOrg(ctx.app, orgId, (c) => insertCustomer(c, orgId, `${slug}@example.com`));
    await asOrg(ctx.app, orgId, async (client) => {
      await client.query("INSERT INTO customer_addresses (customer_id, line1, city, country) VALUES ($1, '1 Main St', 'Surat', 'IN')", [custId]);
      await client.query("INSERT INTO customer_sessions (org_id, customer_id, store_id, session_token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour')", [
        orgId, custId, storeId, tokenHash(slug),
      ]);
      await client.query("INSERT INTO owner_roles (org_id, name) VALUES ($1, 'ops')", [orgId]);
      const { rows: [r] } = await client.query("SELECT id FROM owner_roles WHERE org_id = $1", [orgId]);
      await client.query("INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'orders.read')", [r.id]);
      const memberId = await insertMember(client, orgId, "member");
      await client.query("INSERT INTO role_assignments (role_id, member_id) VALUES ($1, $2)", [r.id, memberId]);
    });
  }
  for (const orgId of [orgA, orgB]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    for (const t of TABLES) assert.equal(counts[t], 1, `org sees 1 row in ${t}`);
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const out = {};
    for (const t of TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TABLES) assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
});

test("p1-07: Zod rejects bad emails, bad token hashes, non-UUID customer links", { skip: !hasDb && skipReason }, () => {
  assert.equal(customerInsertSchema.safeParse({ orgId: randomUUID(), email: "not-an-email" }).success, false);
  assert.equal(
    customerSessionInsertSchema.safeParse({ orgId: randomUUID(), customerId: randomUUID(), storeId: randomUUID(), sessionTokenHash: "short", expiresAt: "2026-11-08T00:00:00.000Z" }).success,
    false,
  );
  assert.equal(
    cartInsertSchema.safeParse({ storeId: randomUUID(), sessionTokenHash: tokenHash("ok"), customerId: "not-a-uuid", currency: "USD", expiresAt: "2026-11-08T00:00:00.000Z" }).success,
    false,
    "customerId must be a UUID, not an opaque string",
  );
  assert.equal(customerInsertSchema.safeParse({ orgId: randomUUID(), email: "a@example.com" }).success, true);
});
