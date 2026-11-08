// @botsteam-commerce/commerce-core — Phase 4 v2.1:
// Integration Registry.
//
// Every connection the business has, with its real status. A
// status is only ever what was actually checked:
//   - 'connected' — a live check passed right now (the test
//     provider, the local storefront, a supplier adapter whose
//     capability is verified);
//   - 'needs_credential' — the connection cannot be attempted
//     until Harshal supplies the key or login. It is never marked
//     connected on a guess, and the check never sends a fake
//     credential;
//   - 'not_configured' — nobody has asked for this connection yet;
//   - 'error' — the last live check failed, with the reason.
//
// The registry is seeded with the connections the business
// actually has (see seedRegistry): the PSP test provider and the
// supplier test adapter are connected (they are local, and the
// check proves it); the AI test provider is connected; Amazon
// SP-API, Razorpay, Stripe, Google Merchant Center and Search
// Console are not connected — SP-API/Razorpay/Stripe need
// credentials Harshal holds, Merchant Center and Search Console
// are not configured. That is the honest state, and the registry
// shows it.

export const INTEGRATION_KINDS = ["psp", "supplier", "marketplace", "ai_provider", "search_console", "merchant_center", "app", "other"];
export const INTEGRATION_STATUSES = ["connected", "needs_credential", "not_configured", "error"];

// The checks that can actually run without a credential. A kind
// not listed here cannot be checked — its check returns
// needs_credential or not_configured, never a fake pass.
const LIVE_CHECKS = {
  psp_test: async (client, orgId) => {
    // The test PSP is the built-in adapter (no network, no key);
    // the check proves its tables are live.
    const { rows: [row] } = await client.query("SELECT COUNT(*)::int AS n FROM payment_intents LIMIT 1");
    return { ok: true, note: `test PSP adapter is built in; ${row.n} payment intent(s) on record` };
  },
  supplier_test: async (client, orgId) => {
    const { rows: [row] } = await client.query("SELECT COUNT(*)::int AS n FROM suppliers WHERE adapter = 'test'");
    return { ok: row.n > 0, note: row.n > 0 ? `${row.n} test supplier(s) registered` : "no test supplier registered yet" };
  },
  ai_test: async () => ({ ok: true, note: "test AI provider is the built-in deterministic provider" }),
};

function integrationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function registerIntegration(client, orgId, { name, kind, scopes = [] }) {
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 200) {
    throw integrationError("invalid_integration_name", "an integration needs a name of 1-200 characters");
  }
  if (!INTEGRATION_KINDS.includes(kind)) throw integrationError("unknown_integration_kind", `unknown integration kind: ${kind}`);
  const { rows: [row] } = await client.query(
    `INSERT INTO ai_integrations (org_id, name, kind, scopes)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (org_id, name) DO UPDATE SET kind = EXCLUDED.kind, scopes = EXCLUDED.scopes, updated_at = now()
     RETURNING id, name, kind, status, scopes, last_check_at, last_check_note`,
    [orgId, name.trim(), kind, JSON.stringify(scopes)],
  );
  return row;
}

export async function listIntegrations(client, orgId) {
  const { rows } = await client.query(
    "SELECT id, name, kind, status, scopes, last_check_at, last_check_note, created_at FROM ai_integrations ORDER BY kind, name",
  );
  return rows;
}

// The check. A name that maps to a live check runs it; anything
// else reports its real state: a credential-gated connection is
// needs_credential, an unconfigured one is not_configured. The
// check never invents a connection.
export async function checkIntegration(client, orgId, integrationId) {
  const { rows: [integration] } = await client.query(
    "SELECT id, name, kind, status FROM ai_integrations WHERE id = $1",
    [integrationId],
  );
  if (!integration) throw integrationError("integration_not_found", "no such integration");
  const key = integration.name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const check = LIVE_CHECKS[key];
  let status;
  let note;
  if (check) {
    const result = await check(client, orgId);
    status = result.ok ? "connected" : "error";
    note = result.note;
  } else if (integration.kind === "psp" || integration.kind === "marketplace" || integration.kind === "supplier") {
    status = "needs_credential";
    note = "this connection needs a key or login Harshal holds — the check was not attempted";
  } else {
    status = "not_configured";
    note = "nobody has asked for this connection yet";
  }
  const { rows: [row] } = await client.query(
    `UPDATE ai_integrations SET status = $1, last_check_at = now(), last_check_note = $2, updated_at = now()
     WHERE id = $3 RETURNING id, name, kind, status, scopes, last_check_at, last_check_note`,
    [status, note, integrationId],
  );
  return row;
}

// The connections the business actually has. Local/test ones are
// checkable now; the credential-gated ones stay needs_credential
// until Harshal supplies the key — the seed never marks them
// connected.
export async function seedRegistry(client, orgId) {
  const entries = [
    { name: "psp_test", kind: "psp", scopes: ["test"] },
    { name: "supplier_test", kind: "supplier", scopes: ["test"] },
    { name: "ai_test", kind: "ai_provider", scopes: ["test"] },
    { name: "amazon_sp_api", kind: "marketplace", scopes: ["SP-API", "Ads"] },
    { name: "razorpay", kind: "psp", scopes: ["live"] },
    { name: "stripe", kind: "psp", scopes: ["live"] },
    { name: "google_merchant_center", kind: "merchant_center", scopes: [] },
    { name: "google_search_console", kind: "search_console", scopes: [] },
  ];
  const registered = [];
  for (const entry of entries) registered.push(await registerIntegration(client, orgId, entry));
  return registered;
}
