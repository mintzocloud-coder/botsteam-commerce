import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  organizations,
  brands,
  stores,
  domains,
  merchants,
  organizationMembers,
  organizationInsertSchema,
  brandInsertSchema,
  storeInsertSchema,
  domainInsertSchema,
  merchantInsertSchema,
  organizationMemberInsertSchema,
} from "./index.mjs";

// Real-Postgres tests for P1-01. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
const DATABASE_URL = process.env.TEST_DATABASE_URL;
const hasDb = Boolean(DATABASE_URL);
const skipReason = "TEST_DATABASE_URL not set — no database to test against";

const TABLES = ["organization_members", "domains", "merchants", "stores", "brands", "organizations"];
const EXPECTED_COLUMNS = {
  organizations: ["id", "slug", "name", "status", "created_at", "updated_at"],
  brands: ["id", "org_id", "slug", "name", "created_at", "updated_at"],
  stores: ["id", "org_id", "brand_id", "slug", "name", "default_currency", "default_country", "default_locale", "status", "created_at", "updated_at"],
  domains: ["id", "store_id", "hostname", "is_primary", "verified_at", "created_at", "updated_at"],
  merchants: ["id", "org_id", "legal_name", "country", "tax_id", "kyc_status", "created_at", "updated_at"],
  organization_members: ["id", "org_id", "user_id", "role", "created_at", "updated_at"],
};

let pool; // owner pool — DDL and setup only, never used by tests
let appPool; // non-superuser app role — all test queries run here
test.before(async () => {
  if (!hasDb) return;
  pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
  await pool.query(`DROP TABLE IF EXISTS ${TABLES.join(", ")} CASCADE`);
  // App role: superusers bypass RLS even when FORCED (this is exactly what
  // failed CI run 42337835310 — the CI postgres POSTGRES_USER is a superuser).
  // Create it if the current user can; on a dev box it is created once by
  // the one-time setup in DEV_SETUP.md (needs a Postgres superuser).
  await pool
    .query(
      `DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'commerce_app') THEN
          CREATE ROLE commerce_app LOGIN NOSUPERUSER PASSWORD 'commerce_app';
        END IF;
      END $$;`,
    )
    .catch(async (err) => {
      if (err.code !== "42501") throw err;
      const { rows } = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'commerce_app'");
      if (!rows.length) {
        throw new Error("commerce_app role missing — run the DEV_SETUP.md one-time setup (needs a Postgres superuser)");
      }
    });
  const migration = readFileSync(new URL("../migrations/0001_p1_01_org_store.sql", import.meta.url), "utf-8");
  await pool.query(migration);
  const appUrl = new URL(DATABASE_URL);
  appUrl.username = "commerce_app";
  appUrl.password = "commerce_app";
  appPool = new pg.Pool({ connectionString: appUrl.toString(), max: 5 });
});
test.after(async () => {
  if (appPool) await appPool.end();
  if (pool) await pool.end();
});

/** Run fn inside a tx with app.org_id set (null = unset, fail-closed). */
async function asOrg(orgId, fn) {
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    if (orgId) await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function insertOrgChain(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
  const brandId = randomUUID();
  await client.query("INSERT INTO brands (id, org_id, slug, name) VALUES ($1, $2, $3, $4)", [brandId, orgId, `${slug}-brand`, `${slug} Brand`]);
  const storeId = randomUUID();
  await client.query(
    "INSERT INTO stores (id, org_id, brand_id, slug, name, default_currency, default_country) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [storeId, orgId, brandId, `${slug}-store`, `${slug} Store`, "USD", "US"],
  );
  await client.query("INSERT INTO domains (store_id, hostname, is_primary) VALUES ($1, $2, true)", [storeId, `${slug}.example.com`]);
  await client.query("INSERT INTO merchants (org_id, legal_name, country) VALUES ($1, $2, $3)", [orgId, `${slug} LLC`, "US"]);
  await client.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, 'owner')", [orgId, `oidc:${slug}-user`]);
  return { brandId, storeId };
}

test("p1-01: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await appPool.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 6, "all 6 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-01: RLS is enabled AND forced on all 6 tables", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await appPool.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-01: one org_isolation policy per table + primary-domain index exist", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await appPool.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TABLES],
  );
  assert.equal(rows.length, 6, "org_isolation policy on every table");
  const idx = await appPool.query("SELECT indexname FROM pg_indexes WHERE indexname = 'domains_one_primary_per_store'");
  assert.equal(idx.rows.length, 1, "partial unique index for one primary domain per store");
});

test("p1-01: org chain inserts via Drizzle round-trip", { skip: !hasDb && skipReason }, async () => {
  const db = createDrizzle(appPool);
  const orgId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    const [org] = await tx.insert(organizations).values({ id: orgId, slug: "drizzle-org", name: "Drizzle Org" }).returning();
    assert.equal(org.slug, "drizzle-org");
    const [brand] = await tx.insert(brands).values({ orgId, slug: "drizzle-brand", name: "Drizzle Brand" }).returning();
    const [store] = await tx
      .insert(stores)
      .values({ orgId, brandId: brand.id, slug: "drizzle-store", name: "Drizzle Store", defaultCurrency: "USD", defaultCountry: "US" })
      .returning();
    assert.equal(store.defaultCurrency, "USD");
    const found = await tx.select().from(stores).where(sql`id = ${store.id}`);
    assert.equal(found.length, 1);
  });
});

test("p1-01: constraints enforced — duplicate brand slug, bad brand FK, second primary domain", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const { storeId } = await asOrg(orgId, (c) => insertOrgChain(c, orgId, "constraint"));
  // Each failing statement aborts its own transaction, so every check gets a
  // fresh transaction (a failed statement poisons the rest of its tx).
  await asOrg(orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO brands (org_id, slug, name) VALUES ($1, $2, $3)", [orgId, "constraint-brand", "Dup"]),
      /duplicate key/,
      "duplicate (org_id, slug) must fail",
    );
  });
  await asOrg(orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO stores (org_id, brand_id, slug, name, default_currency) VALUES ($1, $2, $3, $4, $5)", [
        orgId, randomUUID(), "bad-brand-store", "Bad", "USD",
      ]),
      /violates foreign key/,
      "unknown brand_id must fail",
    );
  });
  await asOrg(orgId, async (client) => {
    await assert.rejects(
      client.query("INSERT INTO domains (store_id, hostname, is_primary) VALUES ($1, $2, true)", [storeId, "second.example.com"]),
      /duplicate key/,
      "second primary domain for one store must fail",
    );
  });
  await asOrg(orgId, async (client) => {
    // A non-primary second domain is fine.
    await client.query("INSERT INTO domains (store_id, hostname, is_primary) VALUES ($1, $2, false)", [storeId, "extra.example.com"]);
  });
});

test("p1-01: RLS isolation — each org sees only its own rows, unset sees nothing", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  await asOrg(orgA, (c) => insertOrgChain(c, orgA, "orga"));
  await asOrg(orgB, (c) => insertOrgChain(c, orgB, "orgb"));
  for (const [orgId, label] of [[orgA, "orga"], [orgB, "orgb"]]) {
    const counts = await asOrg(orgId, async (client) => {
      const out = {};
      for (const t of TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    for (const t of TABLES) {
      assert.equal(counts[t], 1, `${label} session must see exactly 1 row in ${t}`);
    }
  }
  const none = await asOrg(null, async (client) => {
    const out = {};
    for (const t of TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TABLES) {
    assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
  }
});

test("p1-01: Zod rejects bad slugs, currencies, hostnames, roles", { skip: !hasDb && skipReason }, () => {
  assert.equal(organizationInsertSchema.safeParse({ slug: "Bad Slug!", name: "X" }).success, false);
  assert.equal(storeInsertSchema.safeParse({ orgId: randomUUID(), brandId: randomUUID(), slug: "ok", name: "X", defaultCurrency: "usd" }).success, false);
  assert.equal(storeInsertSchema.safeParse({ orgId: randomUUID(), brandId: randomUUID(), slug: "ok", name: "X", defaultCurrency: "USD", defaultCountry: "USA" }).success, false);
  assert.equal(domainInsertSchema.safeParse({ storeId: randomUUID(), hostname: "not a host" }).success, false);
  assert.equal(domainInsertSchema.safeParse({ storeId: randomUUID(), hostname: "UPPER.COM" }).success, false);
  assert.equal(organizationMemberInsertSchema.safeParse({ orgId: randomUUID(), userId: "u1", role: "superuser" }).success, false);
  assert.equal(merchantInsertSchema.safeParse({ orgId: randomUUID(), legalName: "Acme", country: "IN", kycStatus: "verified" }).success, true);
  assert.equal(brandInsertSchema.safeParse({ orgId: randomUUID(), slug: "good-slug-1", name: "B" }).success, true);
});
