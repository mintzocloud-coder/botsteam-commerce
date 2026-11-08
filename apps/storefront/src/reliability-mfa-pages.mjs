// @botsteam-commerce/storefront — Wave 0066: TOTP MFA admin page.
//
// INTEGRATOR WIRING (admin.mjs / server.mjs — this file changes
// neither; the integrator adds the dispatch):
//   import { mfaPage, mfaEnrollRoute, mfaConfirmRoute,
//     mfaDisableRoute, mfaRequiredRoute, mfaVerifyRoute }
//     from "./reliability-mfa-pages.mjs";
//   // handleAdmin POST (CSRF is checked in handleAdmin before
//   // dispatch, exactly as for the 0061 BI routes):
//   //   /admin/reliability/mfa/enroll   -> mfaEnrollRoute
//   //   /admin/reliability/mfa/confirm  -> mfaConfirmRoute
//   //   /admin/reliability/mfa/disable  -> mfaDisableRoute
//   //   /admin/reliability/mfa/required -> mfaRequiredRoute
//   //   /admin/reliability/mfa/verify   -> mfaVerifyRoute
//   // handleAdmin GET:
//   //   /admin/reliability/mfa          -> mfaPage
//   // + ADMIN_NAV entry: { href: "/admin/reliability/mfa", label: "Two-Step Verification (MFA)" }.
//
// Permission: reliability.mfa.manage (added to RBAC_PERMISSIONS
// in Wave 0066). Page functions take { memberId }: when the wiring
// passes one, the view permission is enforced; when it does not,
// the page renders (the BI GET pattern — the owner session gate
// already ran). A null memberId on a POST route fails closed.
//
// One-time display: the TOTP secret + otpauth URI (enroll) and the
// backup codes (confirm) are shown ONCE, on the page the route
// renders directly after the action — never stored, never logged,
// never shown again. Enroll fails closed without MFA_TOTP_KEY.

import { escapeHtml } from "./render.mjs";
import {
  renderAdminPage,
  table,
  getOrgName,
  writeAdminAudit,
  denyWithoutPermission,
} from "./admin.mjs";
import {
  beginMfaEnroll,
  confirmMfaEnroll,
  verifyMfaCode,
  disableMfa,
  setMfaRequired,
  listMfaEnrollments,
} from "../../../packages/commerce-core/src/reliability-mfa.mjs";

export const RELIABILITY_MFA_PERMISSIONS = {
  mfa: "reliability.mfa.manage",
};

async function gateView(client, orgId, memberId, permission) {
  if (memberId === null || memberId === undefined) return null;
  return denyWithoutPermission(client, orgId, memberId, permission);
}

/** GET /admin/reliability/mfa — enrollments for this org's members. */
export async function mfaPage(client, orgId, url, { memberId = null } = {}, error = null, once = null) {
  const denied = await gateView(client, orgId, memberId, RELIABILITY_MFA_PERMISSIONS.mfa);
  if (denied) return denied;
  const orgName = await getOrgName(client, orgId);
  const enrollments = await listMfaEnrollments(client, orgId);
  const mine = memberId ? enrollments.find((e) => e.memberId === memberId) ?? null : null;
  const body = `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<h1>Two-Step Verification (MFA)</h1>
<p>Time-based one-time passwords (RFC 6238, 30-second step, 6 digits) for owner sign-in. The secret is stored only as AES-256-GCM ciphertext and backup codes only as sha256 hashes — the plaintext is shown once, here, and never again. MFA is per-owner opt-in: turning on "required" makes the next sign-in ask for a code; with it off, sign-in proceeds unchanged.</p>
${once?.secret ? `<h2>Your authenticator secret — shown once</h2><p>Scan this URI into your authenticator app, or type the secret in by hand. It will not be shown again.</p><p><code>${escapeHtml(once.otpauthUri)}</code></p><p>Secret: <code>${escapeHtml(once.secret)}</code></p>` : ""}
${once?.backupCodes ? `<h2>Your backup codes — shown once</h2><p>Each code works once, for sign-in, if you lose the authenticator app. Store them somewhere safe — they will not be shown again.</p><ul>${once.backupCodes.map((c) => `<li><code>${escapeHtml(c)}</code></li>`).join("")}</ul>` : ""}
<h2>Your enrollment</h2>
${mine ? `<p>Status: <strong>${escapeHtml(mine.status)}</strong> · Required at sign-in: <strong>${mine.required ? "yes" : "no"}</strong> · Backup codes left: <strong>${mine.backupCodesRemaining}</strong>${mine.lastVerifiedAt ? ` · Last verified: ${escapeHtml(String(mine.lastVerifiedAt))}` : ""}</p>` : "<p>You have no MFA enrollment yet.</p>"}
${!mine || mine.status === "cancelled" || mine.status === "disabled" ? `<h3>Start enrollment</h3><form method="post" action="/admin/reliability/mfa/enroll"><p><label>Require MFA at my next sign-ins <select name="required"><option value="0">No — opt-in only</option><option value="1">Yes — require it</option></select></label> <button type="submit">Generate secret</button></p></form>` : ""}
${mine && mine.status === "pending" ? `<h3>Confirm enrollment</h3><p>Enter the 6-digit code from your authenticator app to activate MFA.</p><form method="post" action="/admin/reliability/mfa/confirm"><p><label>Code <input type="text" name="code" required inputmode="numeric" autocomplete="one-time-code"></label> <button type="submit">Confirm and activate</button></p></form>` : ""}
${mine && mine.status === "active" ? `<h3>Verify a code</h3><form method="post" action="/admin/reliability/mfa/verify"><p><label>Code <input type="text" name="code" required inputmode="numeric" autocomplete="one-time-code"></label> <button type="submit">Verify</button></p></form>
<h3>Require MFA at sign-in</h3><form method="post" action="/admin/reliability/mfa/required"><p><label>Required <select name="required"><option value="1"${mine.required ? " selected" : ""}>Yes — require it</option><option value="0"${!mine.required ? " selected" : ""}>No — opt-in only</option></select></label> <button type="submit">Save</button></p></form>
<h3>Disable MFA</h3><form method="post" action="/admin/reliability/mfa/disable"><p><button type="submit">Disable MFA for my account</button></p></form>` : ""}
<h2>All enrollments in this org</h2>
${table(["Member", "Status", "Required", "Backup codes left", "Last verified"], enrollments.map((e) => [
  escapeHtml(e.memberId.slice(0, 8)),
  escapeHtml(e.status),
  e.required ? "yes" : "no",
  String(e.backupCodesRemaining),
  e.lastVerifiedAt ? escapeHtml(String(e.lastVerifiedAt)) : "—",
]))}
`;
  return { status: 200, html: renderAdminPage({ orgName, title: "Two-Step Verification (MFA)", body }) };
}

function pageUrl() {
  return { searchParams: new URLSearchParams() };
}

/** POST /admin/reliability/mfa/enroll — generate a secret (one-time display). */
export async function mfaEnrollRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_MFA_PERMISSIONS.mfa);
  if (denied) return denied;
  try {
    const { enrollment, secret, otpauthUri } = await beginMfaEnroll(client, orgId, memberId, {
      required: form.get("required") === "1",
    });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_mfa_enrollments", entityId: enrollment.id, action: "reliability_mfa_enroll_begun", details: { required: enrollment.required }, traceId });
    return mfaPage(client, orgId, pageUrl(), { memberId }, null, { secret, otpauthUri });
  } catch (err) {
    const message = err.code === "mfa_key_not_configured"
      ? "MFA is not configured on this server (MFA_TOTP_KEY is missing) — enrollment is refused until it is set."
      : err.message;
    return mfaPage(client, orgId, pageUrl(), { memberId }, message);
  }
}

/** POST /admin/reliability/mfa/confirm — verify the code, activate, show backup codes once. */
export async function mfaConfirmRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_MFA_PERMISSIONS.mfa);
  if (denied) return denied;
  try {
    const { enrollment, backupCodes } = await confirmMfaEnroll(client, orgId, memberId, { code: form.get("code") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_mfa_enrollments", entityId: enrollment.id, action: "reliability_mfa_enroll_confirmed", details: { status: enrollment.status }, traceId });
    return mfaPage(client, orgId, pageUrl(), { memberId }, null, { backupCodes });
  } catch (err) {
    return mfaPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/mfa/disable — active -> disabled. */
export async function mfaDisableRoute(client, orgId, { memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_MFA_PERMISSIONS.mfa);
  if (denied) return denied;
  try {
    const enrollment = await disableMfa(client, orgId, memberId);
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_mfa_enrollments", entityId: enrollment.id, action: "reliability_mfa_disabled", details: { status: enrollment.status }, traceId });
    return { status: 303, redirect: "/admin/reliability/mfa" };
  } catch (err) {
    return mfaPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/mfa/required — opt this owner in/out of MFA enforcement. */
export async function mfaRequiredRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_MFA_PERMISSIONS.mfa);
  if (denied) return denied;
  try {
    const enrollment = await setMfaRequired(client, orgId, memberId, form.get("required") === "1");
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_mfa_enrollments", entityId: enrollment.id, action: "reliability_mfa_required_set", details: { required: enrollment.required }, traceId });
    return { status: 303, redirect: "/admin/reliability/mfa" };
  } catch (err) {
    return mfaPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}

/** POST /admin/reliability/mfa/verify — check a code against the active enrollment. */
export async function mfaVerifyRoute(client, orgId, { form, memberId, traceId }) {
  const denied = await denyWithoutPermission(client, orgId, memberId, RELIABILITY_MFA_PERMISSIONS.mfa);
  if (denied) return denied;
  try {
    const { enrollment } = await verifyMfaCode(client, orgId, memberId, { code: form.get("code") ?? "" });
    await writeAdminAudit(client, { orgId, memberId, entityType: "reliability_mfa_enrollments", entityId: enrollment.id, action: "reliability_mfa_verified", details: {}, traceId });
    return { status: 303, redirect: "/admin/reliability/mfa" };
  } catch (err) {
    return mfaPage(client, orgId, pageUrl(), { memberId }, err.message);
  }
}
