// CSRF protection for admin POSTs (P8-02 — closes the carried gap
// "no CSRF token on admin/cart forms (SameSite=Lax mitigation) — P8").
//
// The token is an HMAC of the owner's session token under a
// server secret (CSRF_SECRET): it is bound to the session, it
// needs no database column, and it is unforgeable without the
// secret. The server injects it into every admin POST form at
// render time (handleAdmin) and validates it before dispatching
// any admin POST. A missing or wrong token is a 403; a missing
// secret fails closed (500) so a misconfigured deploy never
// silently runs without protection.
//
// The cart/checkout forms are a follow-up: they carry the cart
// session token, which can bind a token the same way.

import { createHmac, timingSafeEqual } from "node:crypto";

export function createCsrfToken(sessionToken, secret) {
  if (typeof sessionToken !== "string" || sessionToken.length === 0) {
    throw new Error("a CSRF token needs a session token");
  }
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("CSRF_SECRET is not set — admin POSTs are refused until it is");
  }
  return createHmac("sha256", secret).update(sessionToken).digest("hex");
}

export function verifyCsrfToken(token, sessionToken, secret) {
  if (typeof token !== "string" || token.length === 0) return false;
  let expected;
  try {
    expected = createCsrfToken(sessionToken, secret);
  } catch {
    return false;
  }
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
