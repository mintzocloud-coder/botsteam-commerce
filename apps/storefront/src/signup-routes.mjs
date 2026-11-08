// @botsteam-commerce/storefront — merchant signup / passwordless
// login / partner portal public routes (Wave 0064).
//
// Two dispatchers, wired into server.mjs:
//   * handlePublicAuth — host-independent (no store yet): /signup,
//     /signup/verify, /signup/wizard, /login, /login/verify.
//   * handlePartnerRoutes — store-scoped (the store's host gives
//     the org, which the partner token lookup needs —
//     partner_sessions is FORCE RLS, so the token alone cannot
//     discover its org): /partner, /partner/login, /partner/dashboard.
//
// CSRF on the POSTs follows the existing pattern (csrf.mjs):
// stateless HMAC tokens under CSRF_SECRET, verified before
// dispatch; a missing secret fails closed (500), a wrong token
// is 403. Public forms have no session to bind to (unlike the
// admin forms, which bind to owner_token), so the token is
// `random + "." + HMAC(secret, purpose + ":" + random)` and the
// random rides in the token itself — no cookie, no server state.
//
// The raw verification / login / partner token is NEVER rendered
// in HTML, never logged, and never echoed back in an error page:
// error pages name the problem (unknown / expired link) and the
// next step, never the token. The login request page answers
// "check your email" even for an unknown email, so it cannot be
// used to enumerate merchant accounts.
import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { withTransaction } from "@botsteam-commerce/db";
import { shell, escapeHtml, formatPrice } from "./render.mjs";
import {
  createSignup,
  verifySignup,
  completeSignup,
  getSignupByOrg,
  getWizardProgress,
  requestLoginToken,
  verifyLoginToken,
} from "../../../packages/commerce-core/src/merchant-signup.mjs";
import {
  verifyPartnerToken,
  getVendorDashboard,
  getCreatorDashboard,
} from "../../../packages/commerce-core/src/partner-portal.mjs";
import {
  isMfaRequired,
  verifyMfaCode,
  verifyBackupCode,
} from "../../../packages/commerce-core/src/reliability-mfa.mjs";

// --- Stateless public CSRF (HMAC, same shape as csrf.mjs) -----------

function publicCsrfToken(purpose) {
  const secret = process.env.CSRF_SECRET;
  if (!secret) throw new Error("CSRF_SECRET is not set — public POSTs are refused until it is");
  const random = randomBytes(16).toString("hex");
  const mac = createHmac("sha256", secret).update(`${purpose}:${random}`).digest("hex");
  return `${random}.${mac}`;
}

function verifyPublicCsrfToken(token, purpose) {
  const secret = process.env.CSRF_SECRET;
  if (!secret || typeof token !== "string") return false;
  const [random, mac] = token.split(".");
  if (!random || !mac) return false;
  const expected = createHmac("sha256", secret).update(`${purpose}:${random}`).digest("hex");
  const a = Buffer.from(mac, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function ownerCookie(token) {
  return `owner_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900`;
}

// The pending-login cookie for the MFA step: it carries the
// verified login token (the owner session token) while the owner
// proves the second factor. It is HttpOnly and scoped to /login,
// and is cleared the moment the session is minted (or the login
// is abandoned). The token is NEVER rendered in HTML.
function mfaPendingCookie(token) {
  return `mfa_pending=${token}; Path=/login; HttpOnly; SameSite=Lax; Max-Age=900`;
}

function clearMfaPendingCookie() {
  return "mfa_pending=; Path=/login; HttpOnly; SameSite=Lax; Max-Age=0";
}

function mfaForm(csrf, error = null) {
  return publicPage(
    "Two-step verification",
    `${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
     <p>Your account has two-step verification turned on. Enter the 6-digit code from your authenticator app — or one of your backup codes.</p>
     <form method="post" action="/login/mfa-verify">
       <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">
       <p><label>Code <input type="text" name="code" required autocomplete="one-time-code" inputmode="numeric" value=""></label></p>
       <p><button type="submit">Verify and sign in</button></p>
     </form>
     <p><a href="/login">Request a fresh sign-in link</a></p>`,
  );
}

function partnerCookie(token) {
  return `partner_token=${token}; Path=/partner; HttpOnly; SameSite=Lax; Max-Age=604800`;
}

// --- Minimal standalone pages (no store context yet) -----------------

function publicPage(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

function signupForm(csrf, values = {}, error = null) {
  return publicPage(
    "Start your store",
    `${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
     <form method="post" action="/signup">
       <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">
       <p><label>Email <input type="email" name="email" required value="${escapeHtml(values.email ?? "")}"></label></p>
       <p><label>Business name <input type="text" name="business_name" required value="${escapeHtml(values.businessName ?? "")}"></label></p>
       <p><label>Store slug <input type="text" name="slug" required pattern="[a-z0-9][a-z0-9-]{0,63}" value="${escapeHtml(values.slug ?? "")}"></label></p>
       <p><label>Plan <select name="plan">
         <option value="starter"${values.plan === "starter" ? " selected" : ""}>Starter</option>
         <option value="growth"${values.plan === "growth" ? " selected" : ""}>Growth</option>
         <option value="scale"${values.plan === "scale" ? " selected" : ""}>Scale</option>
       </select></label></p>
       <p><button type="submit">Create my store</button></p>
     </form>
     <p>Already have a store? <a href="/login">Sign in</a></p>`,
  );
}

function loginForm(csrf, values = {}, error = null) {
  return publicPage(
    "Sign in",
    `${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
     <p>No password — we email you a sign-in link that works for 15 minutes.</p>
     <form method="post" action="/login">
       <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">
       <p><label>Email <input type="email" name="email" required value="${escapeHtml(values.email ?? "")}"></label></p>
       <p><button type="submit">Email me a sign-in link</button></p>
     </form>
     <p>New here? <a href="/signup">Start your store</a></p>`,
  );
}

const VERIFY_MESSAGES = {
  signup_token_unknown: "That verification link isn't recognised — it may have been used already. Sign up again for a fresh link.",
  signup_token_expired: "That verification link has expired (24 hours). Sign up again for a fresh link.",
  signup_not_verified: "This signup hasn't been verified yet — use the link in your verification email first.",
  signup_not_found: "That signup couldn't be found.",
  login_token_unknown: "That sign-in link isn't recognised or has expired (15 minutes). Request a fresh one.",
  partner_token_unknown: "That partner link isn't recognised. Ask the store owner for a fresh login link.",
  partner_token_revoked: "That partner link was revoked. Ask the store owner for a fresh login link.",
  partner_token_expired: "That partner link has expired (7 days). Ask the store owner for a fresh login link.",
};

function friendlyError(err) {
  if (err && typeof err.code === "string" && VERIFY_MESSAGES[err.code]) return VERIFY_MESSAGES[err.code];
  return "Something went wrong — please try again.";
}

// --- Host-independent: /signup + /login -------------------------------

export async function handlePublicAuth(pool, req, rawUrl, cookies, readFormBody) {
  const path = rawUrl.pathname;
  const isSignup = path === "/signup" || path === "/signup/verify" || path === "/signup/wizard";
  const isLogin = path === "/login" || path === "/login/verify" || path === "/login/mfa-verify";
  if (!isSignup && !isLogin) return null;

  try {
    if (path === "/signup" && req.method === "GET") {
      return { status: 200, html: signupForm(publicCsrfToken("signup")) };
    }
    if (path === "/signup" && req.method === "POST") {
      const form = await readFormBody(req);
      if (!verifyPublicCsrfToken(form.get("csrf_token"), "signup")) {
        return { status: 403, html: publicPage("Forbidden", "<p>That form submission couldn't be verified. Please go back and try again.</p>") };
      }
      const values = { email: form.get("email") ?? "", businessName: form.get("business_name") ?? "", slug: form.get("slug") ?? "", plan: form.get("plan") ?? "starter" };
      try {
        await withTransaction(pool, async (client) => {
          await createSignup(client, values);
        });
      } catch (err) {
        const message = err.code === "signup_email_taken"
          ? "An account with that email already exists — try signing in instead."
          : err.message;
        return { status: 400, html: signupForm(publicCsrfToken("signup"), values, message) };
      }
      return {
        status: 200,
        html: publicPage(
          "Check your email",
          "<p>Your verification email is queued — check your inbox for the link to finish setting up your store.</p>" +
            "<p>Delivery is queued until a mail provider is connected; the link in that email takes you to the setup wizard.</p>" +
            '<p><a href="/login">Sign in once you have verified</a></p>',
        ),
      };
    }
    if (path === "/signup/verify" && req.method === "GET") {
      const token = rawUrl.searchParams.get("token") ?? "";
      let orgId;
      try {
        orgId = await withTransaction(pool, async (client) => {
          const signup = await verifySignup(client, { token });
          const done = await completeSignup(client, { signupId: signup.id });
          return done.orgId;
        });
      } catch (err) {
        return { status: 400, html: publicPage("Verification failed", `<p>${escapeHtml(friendlyError(err))}</p><p><a href="/signup">Sign up again</a></p>`) };
      }
      return { redirect: `/signup/wizard?org=${encodeURIComponent(orgId)}` };
    }
    if (path === "/signup/wizard" && req.method === "GET") {
      const orgId = rawUrl.searchParams.get("org") ?? "";
      if (!orgId) {
        return { status: 200, html: publicPage("Setup wizard", "<p>Use the link from your verification email to open your setup wizard.</p>") };
      }
      const progress = await withTransaction(pool, async (client) => getWizardProgress(client, orgId));
      const signup = await withTransaction(pool, async (client) => getSignupByOrg(client, orgId));
      const steps = progress.steps.map((s) => `<li>${escapeHtml(s.key)}: ${s.done ? "done" : "to do"}</li>`).join("");
      const pendingNote = signup && signup.status === "verified"
        ? "<p>Your trial subscription is still being set up — the store is ready to build meanwhile.</p>"
        : "";
      return {
        status: 200,
        html: publicPage(
          "Setup wizard",
          `${pendingNote}<ol>${steps}</ol><p>Current step: ${escapeHtml(progress.currentStep)}</p><p><a href="/login">Sign in to your store</a></p>`,
        ),
      };
    }
    if (path === "/login" && req.method === "GET") {
      return { status: 200, html: loginForm(publicCsrfToken("login")) };
    }
    if (path === "/login" && req.method === "POST") {
      const form = await readFormBody(req);
      if (!verifyPublicCsrfToken(form.get("csrf_token"), "login")) {
        return { status: 403, html: publicPage("Forbidden", "<p>That form submission couldn't be verified. Please go back and try again.</p>") };
      }
      const email = form.get("email") ?? "";
      try {
        await withTransaction(pool, async (client) => {
          await requestLoginToken(client, { email });
        });
      } catch (err) {
        if (err.code === "login_email_unknown") {
          // Same answer either way: the page must not reveal
          // whether the email has an account.
        } else if (err.code === "signup_bad_email") {
          return { status: 400, html: loginForm(publicCsrfToken("login"), { email }, err.message) };
        } else {
          throw err;
        }
      }
      return {
        status: 200,
        html: publicPage("Check your email", "<p>If an account exists for that email, a sign-in link is on its way — it works for 15 minutes.</p>"),
      };
    }
    if (path === "/login/verify" && req.method === "GET") {
      const token = rawUrl.searchParams.get("token") ?? "";
      let verified;
      let mfaRequired = false;
      try {
        verified = await withTransaction(pool, async (client) => {
          const v = await verifyLoginToken(client, { token });
          // MFA check runs under the resolved org (the MFA table
          // is FORCE RLS): a member with an active enrollment and
          // required=true does NOT get a session yet.
          const previousOrg = (await client.query("SELECT current_setting('app.org_id', true) AS v")).rows[0].v;
          try {
            await client.query("SELECT set_config('app.org_id', $1, true)", [v.orgId]);
            mfaRequired = await isMfaRequired(client, v.orgId, v.memberId);
          } finally {
            await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
          }
          return v;
        });
      } catch (err) {
        return { status: 400, html: publicPage("Sign-in failed", `<p>${escapeHtml(friendlyError(err))}</p><p><a href="/login">Request a fresh link</a></p>`) };
      }
      if (mfaRequired) {
        // The verified login token rides in an HttpOnly cookie to
        // the MFA step — never in HTML, never in a URL.
        return { status: 200, html: mfaForm(publicCsrfToken("login-mfa")), setCookie: [mfaPendingCookie(token)] };
      }
      // The verified token IS the owner session token: it goes
      // straight into the owner_token cookie for /admin.
      return { redirect: "/admin", setCookie: [ownerCookie(token)] };
    }
    if (path === "/login/mfa-verify" && req.method === "GET") {
      // Re-render the form when the pending cookie is present
      // (e.g. after a wrong code); otherwise back to /login.
      if (!cookies.mfa_pending) return { redirect: "/login" };
      return { status: 200, html: mfaForm(publicCsrfToken("login-mfa")) };
    }
    if (path === "/login/mfa-verify" && req.method === "POST") {
      const form = await readFormBody(req);
      if (!verifyPublicCsrfToken(form.get("csrf_token"), "login-mfa")) {
        return { status: 403, html: publicPage("Forbidden", "<p>That form submission couldn't be verified. Please go back and try again.</p>") };
      }
      // Pending token from the HttpOnly cookie (form field
      // accepted as a fallback — never rendered anywhere).
      const token = cookies.mfa_pending ?? form.get("login_token") ?? "";
      const code = (form.get("code") ?? "").trim();
      if (!token || !code) {
        return { status: 400, html: mfaForm(publicCsrfToken("login-mfa"), "Enter the code from your authenticator app.") };
      }
      try {
        await withTransaction(pool, async (client) => {
          const v = await verifyLoginToken(client, { token });
          const previousOrg = (await client.query("SELECT current_setting('app.org_id', true) AS v")).rows[0].v;
          try {
            await client.query("SELECT set_config('app.org_id', $1, true)", [v.orgId]);
            try {
              await verifyMfaCode(client, v.orgId, v.memberId, { code });
            } catch (totpErr) {
              if (totpErr.code !== "mfa_code_invalid") throw totpErr;
              // A backup code is accepted in the same field.
              await verifyBackupCode(client, v.orgId, v.memberId, { code });
            }
          } finally {
            await client.query("SELECT set_config('app.org_id', $1, true)", [previousOrg || ""]);
          }
        });
      } catch (err) {
        if (err.code === "mfa_code_invalid" || err.code === "mfa_not_active" || err.code === "login_token_unknown") {
          return { status: 400, html: mfaForm(publicCsrfToken("login-mfa"), "That code doesn't match — try again, or use a backup code.") };
        }
        throw err;
      }
      // Second factor proved: mint the session (the verified
      // login token IS the owner session token) and clear the
      // pending cookie.
      return { redirect: "/admin", setCookie: [ownerCookie(token), clearMfaPendingCookie()] };
    }
    return { status: 404, html: publicPage("Not found", "<p>This page does not exist.</p>") };
  } catch (err) {
    if (err && err.message === "CSRF_SECRET is not set — public POSTs are refused until it is") {
      return { status: 500, html: publicPage("Unavailable", "<p>CSRF_SECRET is not set</p>") };
    }
    throw err;
  }
}

// --- Store-scoped: /partner --------------------------------------------

function partnerLoginForm(csrf, values = {}, error = null) {
  return publicPage(
    "Partner sign-in",
    `${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
     <p>Partners sign in with a link from the store owner — no password. If you don't have a link yet, ask the store owner for one.</p>
     <form method="post" action="/partner/login">
       <input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">
       <p><label>I am a <select name="partner_kind">
         <option value="vendor"${values.partnerKind === "vendor" ? " selected" : ""}>Vendor</option>
         <option value="creator"${values.partnerKind === "creator" ? " selected" : ""}>Creator</option>
       </select></label></p>
       <p><label>My vendor / creator ID <input type="text" name="id" required value="${escapeHtml(values.id ?? "")}"></label></p>
       <p><button type="submit">Request a login link</button></p>
     </form>`,
  );
}

function askOwnerPage() {
  return publicPage(
    "Ask the store owner",
    "<p>Login links are issued by the store owner. Ask the store owner for your login link — they will send it to the email they have for you.</p>",
  );
}

function money(minor, currency) {
  if (minor === null || minor === undefined) return "unknown";
  return formatPrice(Number(minor), currency ?? "USD");
}

export async function handlePartnerRoutes(client, store, ctx, req, rawUrl, cookies, readFormBody) {
  const path = rawUrl.pathname;
  const isPartner = path === "/partner" || path === "/partner/login" || path === "/partner/dashboard";
  if (!isPartner) return null;

  const shellPage = (title, body) => ({
    status: 200,
    html: shell({ title: `${title} — ${ctx.store.name}`, brand: ctx.store.name, tokens: ctx.tokens, nav: ctx.nav, legal: ctx.legal, chrome: ctx.chrome, body: `<h1>${escapeHtml(title)}</h1>${body}` }),
  });

  if (path === "/partner" && req.method === "GET") {
    return shellPage("Partner portal", '<p>Vendors and creators sign in with a link from the store owner.</p><p><a href="/partner/login">Partner sign-in</a></p>');
  }
  if (path === "/partner" && req.method === "POST") {
    const form = await readFormBody(req);
    if (!verifyPublicCsrfToken(form.get("csrf_token"), "partner")) {
      return { status: 403, html: publicPage("Forbidden", "<p>That form submission couldn't be verified. Please go back and try again.</p>") };
    }
    return { status: 200, html: askOwnerPage() };
  }
  if (path === "/partner/login" && req.method === "GET") {
    const token = rawUrl.searchParams.get("token") ?? "";
    if (token) {
      try {
        await verifyPartnerToken(client, { token, orgId: store.orgId });
      } catch (err) {
        return { status: 400, html: publicPage("Partner sign-in failed", `<p>${escapeHtml(friendlyError(err))}</p><p><a href="/partner/login">Request a login link</a></p>`) };
      }
      // The verified token IS the partner session token: it goes
      // straight into the partner_token cookie for the dashboard.
      return { redirect: "/partner/dashboard", setCookie: [partnerCookie(token)] };
    }
    return { status: 200, html: partnerLoginForm(publicCsrfToken("partner")) };
  }
  if (path === "/partner/login" && req.method === "POST") {
    const form = await readFormBody(req);
    if (!verifyPublicCsrfToken(form.get("csrf_token"), "partner")) {
      return { status: 403, html: publicPage("Forbidden", "<p>That form submission couldn't be verified. Please go back and try again.</p>") };
    }
    // Token issuance is owner-side (admin): a partner request
    // never mints a token — the owner delivers the link.
    return { status: 200, html: askOwnerPage() };
  }
  if (path === "/partner/dashboard" && req.method === "GET") {
    const token = cookies.partner_token ?? "";
    let verified;
    try {
      verified = await verifyPartnerToken(client, { token, orgId: store.orgId });
    } catch {
      return { redirect: "/partner/login" };
    }
    if (verified.partnerKind === "vendor") {
      const dash = await getVendorDashboard(client, store.orgId, verified.vendorId);
      const offers = dash.offers.map((o) => `<li>${escapeHtml(o.variant_id.slice(0, 8))} — ${escapeHtml(money(o.price_minor, o.currency))} (${escapeHtml(o.status)})</li>`).join("") || "<li>No offers yet.</li>";
      const orders = dash.orders.map((o) => `<li>${escapeHtml(o.order_number)} — ${escapeHtml(o.status)} — ${escapeHtml(money(o.total_minor, o.currency))}</li>`).join("") || "<li>No orders yet.</li>";
      const commissions = dash.commissions.map((c) => `<li>Order ${escapeHtml(c.order_id.slice(0, 8))} — revenue ${escapeHtml(money(c.revenue_minor, "USD"))}, commission ${escapeHtml(money(c.commission_minor, "USD"))} (${escapeHtml(c.status)})</li>`).join("") || "<li>No commissions yet.</li>";
      return shellPage(
        "Vendor dashboard",
        `<p>${escapeHtml(dash.vendor.name)} — read-only. Payouts are handled by the store owner; this page never moves money.</p>` +
          `<h2>Offers</h2><ul>${offers}</ul><h2>Orders</h2><ul>${orders}</ul><h2>Commissions (from realised margin)</h2><ul>${commissions}</ul>` +
          `<p>Total revenue: ${escapeHtml(money(dash.totals.revenueMinor, "USD"))} · Total commission: ${escapeHtml(money(dash.totals.commissionMinor, "USD"))}${dash.totals.commissionUnknown ? " (some commissions unknown)" : ""}</p>`,
      );
    }
    const dash = await getCreatorDashboard(client, store.orgId, verified.creatorId);
    const content = dash.content.map((c) => `<li>${escapeHtml(c.kind)} — ${escapeHtml(c.status)}${c.body ? `: ${escapeHtml(c.body.slice(0, 120))}` : ""}</li>`).join("") || "<li>No content yet.</li>";
    const statements = dash.payoutStatements.map((s) => `<li>${escapeHtml(String(s.period_start))} to ${escapeHtml(String(s.period_end))} — ${escapeHtml(money(s.amount_minor, "USD"))} (${escapeHtml(s.status)})</li>`).join("") || "<li>No payout statements yet.</li>";
    return shellPage(
      "Creator dashboard",
      `<p>${escapeHtml(dash.creator.display_name)} — read-only. Payouts are handled by the store owner; this page never moves money.</p>` +
        `<h2>Content</h2><ul>${content}</ul><h2>Payout statements</h2><ul>${statements}</ul>` +
        `<h2>Referrals</h2><p>${dash.referralStats.total} referral(s), ${dash.referralStats.rewarded} rewarded, ${dash.referralStats.referrerRewardPoints} reward points.</p>`,
    );
  }
  return { status: 404, html: publicPage("Not found", "<p>This page does not exist.</p>") };
}
