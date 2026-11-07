// CSRF tokens for admin POSTs (P8-02): an HMAC of the owner
// session token under CSRF_SECRET — bound to the session, no DB
// column, unforgeable without the secret.
import test from "node:test";
import assert from "node:assert/strict";
import { createCsrfToken, verifyCsrfToken } from "./csrf.mjs";

const SECRET = "test-csrf-secret";
const SESSION = "owner-session-token-abc";

test("csrf: the token is deterministic for a session and verifies", () => {
  const a = createCsrfToken(SESSION, SECRET);
  const b = createCsrfToken(SESSION, SECRET);
  assert.equal(a, b);
  assert.equal(a.length, 64); // sha256 hex
  assert.equal(verifyCsrfToken(a, SESSION, SECRET), true);
});

test("csrf: a token from another session, a tampered token or a wrong secret fails", () => {
  const token = createCsrfToken(SESSION, SECRET);
  assert.equal(verifyCsrfToken(token, "another-session", SECRET), false);
  assert.equal(verifyCsrfToken(token.slice(0, -1) + "0", SESSION, SECRET), false);
  assert.equal(verifyCsrfToken(token, SESSION, "wrong-secret"), false);
  assert.equal(verifyCsrfToken("", SESSION, SECRET), false);
  assert.equal(verifyCsrfToken(null, SESSION, SECRET), false);
});

test("csrf: a missing session token or secret throws at creation (fail closed)", () => {
  assert.throws(() => createCsrfToken("", SECRET), /session token/);
  assert.throws(() => createCsrfToken(SESSION, ""), /CSRF_SECRET/);
  assert.equal(verifyCsrfToken("whatever", SESSION, ""), false);
});
