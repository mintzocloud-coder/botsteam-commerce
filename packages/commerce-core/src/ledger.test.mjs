import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createDrizzle,
  ledgerEntries,
  fxRateInsertSchema,
  ledgerAccountInsertSchema,
  ledgerEntryInsertSchema,
} from "./index.mjs";
import { setupTestDb, teardownTestDb, asOrg, hasDb, skipReason } from "./db-setup.mjs";

// Real-Postgres tests for P1-06. SKIP loudly when no database is configured.
//   TEST_DATABASE_URL=postgresql://commerce_test:commerce_test@localhost:5432/commerce_test npm test
// Test files run serially (root test script: --test-concurrency=1) because
// every file resets the same disposable database.

const TENANT_TABLES = ["ledger_journals", "ledger_accounts", "ledger_entries"];
const TABLES = [...TENANT_TABLES, "fx_rates"];
const EXPECTED_COLUMNS = {
  fx_rates: ["id", "base_currency", "quote_currency", "rate", "valid_from", "valid_until", "source", "created_at"],
  ledger_journals: ["id", "org_id", "reporting_currency", "memo", "created_at"],
  ledger_accounts: ["id", "org_id", "code", "name", "account_type", "currency", "is_system", "created_at", "updated_at"],
  ledger_entries: ["id", "org_id", "journal_id", "account_id", "entry_type", "amount_minor", "currency", "fx_rate", "base_amount_minor", "reference_type", "reference_id", "memo", "created_at"],
};

let ctx;
test.before(async () => {
  if (!hasDb) return;
  ctx = await setupTestDb();
});
test.after(async () => {
  if (ctx) await teardownTestDb(ctx);
});

async function insertOrg(client, orgId, slug) {
  await client.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, slug, `${slug} Org`]);
}

async function insertAccount(client, orgId, code, type, currency) {
  const { rows: [a] } = await client.query(
    "INSERT INTO ledger_accounts (org_id, code, name, account_type, currency, is_system) VALUES ($1, $2, $3, $4, $5, true) RETURNING id",
    [orgId, code, code, type, currency],
  );
  return a.id;
}

async function insertJournal(client, orgId, reportingCurrency) {
  const { rows: [j] } = await client.query(
    "INSERT INTO ledger_journals (org_id, reporting_currency) VALUES ($1, $2) RETURNING id",
    [orgId, reportingCurrency],
  );
  return j.id;
}

test("p1-06: migration creates all tables with the expected columns (drift check)", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) GROUP BY table_name",
    [TABLES],
  );
  assert.equal(rows.length, 4, "all 4 tables must exist");
  for (const row of rows) {
    assert.equal(row.cols, EXPECTED_COLUMNS[row.table_name].join(","), `columns of ${row.table_name}`);
  }
});

test("p1-06: RLS is enabled AND forced on the 3 tenant tables; fx_rates has no RLS by design", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relkind = 'r' AND relname = ANY($1)",
    [TABLES],
  );
  assert.equal(rows.length, 4);
  for (const row of rows) {
    if (row.relname === "fx_rates") {
      assert.equal(row.relrowsecurity, false, "fx_rates is global config — no RLS by design");
      continue;
    }
    assert.equal(row.relrowsecurity, true, `${row.relname} RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} RLS forced`);
  }
});

test("p1-06: one org_isolation policy per tenant table + get_fx_rate function exists", { skip: !hasDb && skipReason }, async () => {
  const { rows } = await ctx.app.query(
    "SELECT tablename FROM pg_policies WHERE tablename = ANY($1) AND policyname = 'org_isolation'",
    [TENANT_TABLES],
  );
  assert.equal(rows.length, 3, "org_isolation policy on every tenant table");
  const fn = await ctx.app.query("SELECT proname FROM pg_proc WHERE proname IN ('get_fx_rate', 'check_journal_balanced', 'check_entry_fx')");
  assert.equal(fn.rows.length, 3, "ledger functions exist");
});

test("p1-06: balanced journal commits — debits equal credits, readable via Drizzle", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const ids = await asOrg(ctx.app, orgId, async (client) => {
    await insertOrg(client, orgId, "balanced");
    const cash = await insertAccount(client, orgId, "CASH", "asset", "USD");
    const revenue = await insertAccount(client, orgId, "REVENUE", "revenue", "USD");
    const journal = await insertJournal(client, orgId, "USD");
    const orderId = randomUUID();
    await client.query(
      "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency, reference_type, reference_id) VALUES ($1, $2, $3, 'debit', 5997, 'USD', 'merchant_orders', $4), ($1, $2, $5, 'credit', 5997, 'USD', 'merchant_orders', $4)",
      [orgId, journal, cash, orderId, revenue],
    );
    return { cash, revenue, journal, orderId };
  });
  const db = createDrizzle(ctx.app);
  const entries = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    return tx.select().from(ledgerEntries).where(sql`journal_id = ${ids.journal}`);
  });
  assert.equal(entries.length, 2);
  const debit = entries.find((e) => e.entryType === "debit");
  const credit = entries.find((e) => e.entryType === "credit");
  assert.equal(debit.amountMinor, 5997);
  assert.equal(credit.amountMinor, 5997);
  assert.equal(debit.referenceId, ids.orderId);
});

test("p1-06: one journal can hold several currencies, each balanced separately (with pinned FX)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await insertOrg(client, orgId, "multi");
    const cashUsd = await insertAccount(client, orgId, "CASH-USD", "asset", "USD");
    const revUsd = await insertAccount(client, orgId, "REV-USD", "revenue", "USD");
    const cashEur = await insertAccount(client, orgId, "CASH-EUR", "asset", "EUR");
    const revEur = await insertAccount(client, orgId, "REV-EUR", "revenue", "EUR");
    const journal = await insertJournal(client, orgId, "USD");
    // USD pair: no FX fields (reporting currency). EUR pair: pinned at 1.08.
    await client.query(
      `INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency, fx_rate, base_amount_minor) VALUES
        ($1, $2, $3, 'debit', 1000, 'USD', NULL, NULL),
        ($1, $2, $4, 'credit', 1000, 'USD', NULL, NULL),
        ($1, $2, $5, 'debit', 500, 'EUR', 1.08, 540),
        ($1, $2, $6, 'credit', 500, 'EUR', 1.08, 540)`,
      [orgId, journal, cashUsd, revUsd, cashEur, revEur],
    );
    const { rows } = await client.query(
      "SELECT currency, SUM(CASE WHEN entry_type = 'debit' THEN amount_minor ELSE -amount_minor END)::int AS net FROM ledger_entries WHERE journal_id = $1 GROUP BY currency ORDER BY currency",
      [journal],
    );
    assert.deepEqual(rows.map((r) => [r.currency, r.net]), [["EUR", 0], ["USD", 0]]);
  });
});

test("p1-06: unbalanced journal fails at COMMIT (deferred balance trigger)", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await assert.rejects(
    asOrg(ctx.app, orgId, async (client) => {
      await insertOrg(client, orgId, "unbalanced");
      const cash = await insertAccount(client, orgId, "CASH", "asset", "USD");
      const journal = await insertJournal(client, orgId, "USD");
      await client.query(
        "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', 100, 'USD')",
        [orgId, journal, cash],
      );
    }),
    /not balanced/,
    "a journal with only a debit must fail at commit",
  );
  // The failed transaction rolled back: nothing was written.
  const count = await asOrg(ctx.app, orgId, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM ledger_entries");
    return rows[0].n;
  });
  assert.equal(count, 0);
});

test("p1-06: FX — pinned rate lookup, exact conversion, and the FX-field rules", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await insertOrg(client, orgId, "fx");
    await client.query(
      "INSERT INTO fx_rates (base_currency, quote_currency, rate, valid_from, valid_until, source) VALUES ('USD', 'EUR', 0.92, now() - interval '1 hour', now() + interval '1 day', 'test')",
    );
  });
  const rate = await ctx.app.query("SELECT get_fx_rate('USD', 'EUR') AS r");
  assert.equal(parseFloat(rate.rows[0].r), 0.92, "current pinned rate is 0.92");
  const missing = await ctx.app.query("SELECT get_fx_rate('USD', 'INR') AS r");
  assert.equal(missing.rows[0].r, null, "no pinned rate returns NULL");
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO fx_rates (base_currency, quote_currency, rate, valid_from, valid_until, source) VALUES ('USD', 'USD', 1, now(), now() + interval '1 day', 'test')",
      ),
      /violates check constraint/,
      "same-currency rate must fail",
    );
  });
  const acct = await asOrg(ctx.app, orgId, async (client) => {
    const cashEur = await insertAccount(client, orgId, "CASH-EUR", "asset", "EUR");
    const cashUsd = await insertAccount(client, orgId, "CASH-USD", "asset", "USD");
    const journal = await insertJournal(client, orgId, "USD");
    return { cashEur, cashUsd, journal };
  });
  // Wrong converted amount fails (10000 * 0.92 = 9200, not 9201).
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency, fx_rate, base_amount_minor) VALUES ($1, $2, $3, 'debit', 10000, 'EUR', 0.92, 9201)",
        [orgId, acct.journal, acct.cashEur],
      ),
      /must equal ROUND/,
      "wrong base_amount_minor must fail",
    );
  });
  // Foreign-currency entry without FX fields fails.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', 10000, 'EUR')",
        [orgId, acct.journal, acct.cashEur],
      ),
      /must pin fx_rate/,
      "foreign entry without FX fields must fail",
    );
  });
  // Reporting-currency entry WITH FX fields fails.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency, fx_rate, base_amount_minor) VALUES ($1, $2, $3, 'debit', 100, 'USD', 1, 100)",
        [orgId, acct.journal, acct.cashUsd],
      ),
      /must not carry FX fields/,
      "reporting-currency entry with FX fields must fail",
    );
  });
  // Entry currency must equal its account's currency.
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query(
        "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', 100, 'EUR')",
        [orgId, acct.journal, acct.cashUsd],
      ),
      /must equal its account currency/,
      "EUR entry into a USD account must fail",
    );
  });
});

test("p1-06: ledger entries are append-only", { skip: !hasDb && skipReason }, async () => {
  const orgId = randomUUID();
  const entryId = randomUUID();
  await asOrg(ctx.app, orgId, async (client) => {
    await insertOrg(client, orgId, "append");
    const cash = await insertAccount(client, orgId, "CASH", "asset", "USD");
    const revenue = await insertAccount(client, orgId, "REVENUE", "revenue", "USD");
    const journal = await insertJournal(client, orgId, "USD");
    await client.query(
      "INSERT INTO ledger_entries (id, org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, $4, 'debit', 100, 'USD'), (gen_random_uuid(), $2, $3, $5, 'credit', 100, 'USD')",
      [entryId, orgId, journal, cash, revenue],
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(
      client.query("UPDATE ledger_entries SET amount_minor = 200 WHERE id = $1", [entryId]),
      /append-only/,
      "editing a ledger entry must fail",
    );
  });
  await asOrg(ctx.app, orgId, async (client) => {
    await assert.rejects(client.query("DELETE FROM ledger_entries WHERE id = $1", [entryId]), /append-only/, "deleting a ledger entry must fail");
  });
});

test("p1-06: RLS isolation — each org sees only its own ledger, unset sees nothing; FX rates are global", { skip: !hasDb && skipReason }, async () => {
  const orgA = randomUUID();
  const orgB = randomUUID();
  for (const [orgId, slug] of [[orgA, "ledga"], [orgB, "ledgb"]]) {
    await asOrg(ctx.app, orgId, async (client) => {
      await insertOrg(client, orgId, slug);
      const cash = await insertAccount(client, orgId, "CASH", "asset", "USD");
      const revenue = await insertAccount(client, orgId, "REVENUE", "revenue", "USD");
      const journal = await insertJournal(client, orgId, "USD");
      await client.query(
        "INSERT INTO ledger_entries (org_id, journal_id, account_id, entry_type, amount_minor, currency) VALUES ($1, $2, $3, 'debit', 100, 'USD'), ($1, $2, $4, 'credit', 100, 'USD')",
        [orgId, journal, cash, revenue],
      );
    });
  }
  for (const orgId of [orgA, orgB]) {
    const counts = await asOrg(ctx.app, orgId, async (client) => {
      const out = {};
      for (const t of TENANT_TABLES) {
        const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
        out[t] = rows[0].n;
      }
      return out;
    });
    assert.equal(counts.ledger_journals, 1);
    assert.equal(counts.ledger_accounts, 2);
    assert.equal(counts.ledger_entries, 2);
  }
  const none = await asOrg(ctx.app, null, async (client) => {
    const out = {};
    for (const t of TENANT_TABLES) {
      const { rows } = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
      out[t] = rows[0].n;
    }
    return out;
  });
  for (const t of TENANT_TABLES) assert.equal(none[t], 0, `unset session must see 0 rows in ${t}`);
  // FX rates have no RLS: readable even without an org set.
  const fx = await asOrg(ctx.app, null, async (client) => {
    const { rows } = await client.query("SELECT COUNT(*)::int AS n FROM fx_rates");
    return rows[0].n;
  });
  assert.equal(fx, 1, "the pinned USD->EUR rate is visible globally");
});

test("p1-06: Zod rejects negative amounts, bad entry types, zero rates, same-currency rates", { skip: !hasDb && skipReason }, () => {
  assert.equal(
    ledgerEntryInsertSchema.safeParse({ orgId: randomUUID(), journalId: randomUUID(), accountId: randomUUID(), entryType: "debit", amountMinor: -5, currency: "USD" }).success,
    false,
  );
  assert.equal(
    ledgerEntryInsertSchema.safeParse({ orgId: randomUUID(), journalId: randomUUID(), accountId: randomUUID(), entryType: "move", amountMinor: 5, currency: "USD" }).success,
    false,
  );
  assert.equal(
    fxRateInsertSchema.safeParse({ baseCurrency: "USD", quoteCurrency: "EUR", rate: 0, validUntil: "2026-11-08T00:00:00.000Z", source: "test" }).success,
    false,
  );
  assert.equal(
    fxRateInsertSchema.safeParse({ baseCurrency: "USD", quoteCurrency: "USD", rate: 1, validUntil: "2026-11-08T00:00:00.000Z", source: "test" }).success,
    false,
  );
  assert.equal(ledgerAccountInsertSchema.safeParse({ orgId: randomUUID(), code: "CASH", name: "Cash", accountType: "asset", currency: "USD" }).success, true);
});
