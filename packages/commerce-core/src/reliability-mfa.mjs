// @botsteam-commerce/commerce-core — Wave 0066: TOTP MFA for owner
// sessions (Blueprint §26/§55).
//
// reliability_mfa_enrollments machine: pending -> active /
// cancelled; active -> disabled; disabled -> active. The TOTP
// secret is NEVER stored in plaintext: it is AES-256-GCM
// ciphertext under MFA_TOTP_KEY (64 hex chars = 32 bytes, from
// the environment). Enroll fails closed without a valid key.
// Backup codes are stored only as sha256 hashes and are CONSUMED
// on use. required = this owner opted in to MFA enforcement
// (per-owner opt-in; forcing it globally is an owner decision,
// not a wave decision).
//
// TOTP is RFC 6238 implemented by hand (HMAC-SHA1, 30s step, 6
// digits, ±1 step window) and base32 is implemented by hand —
// node:crypto only, no new dependency.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.
// The plaintext secret / backup codes are returned ONCE, to the
// caller that displays them — never logged, never stored.

import {
  randomBytes,
  randomInt,
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { walkMachine } from "./ai-manager.mjs";

function mfaError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const MFA_TOTP_STEP_SECONDS = 30;
export const MFA_TOTP_DIGITS = 6;
export const MFA_BACKUP_CODE_COUNT = 8;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 encode (no padding — otpauth URIs omit it). */
export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4648 base32 decode (padding tolerated, case-insensitive). */
export function base32Decode(text) {
  const clean = String(text ?? "").replace(/=+$/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx < 0) throw mfaError("mfa_secret_invalid", "not a valid base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function mfaKey() {
  const raw = process.env.MFA_TOTP_KEY;
  if (typeof raw !== "string" || !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw mfaError("mfa_key_not_configured", "MFA_TOTP_KEY must be 64 hex characters (32 bytes)");
  }
  return Buffer.from(raw, "hex");
}

function encryptSecret(key, secretBytes) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secretBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, ciphertext, tag].map((b) => b.toString("base64")).join(".");
}

function decryptSecret(key, stored) {
  const parts = String(stored ?? "").split(".");
  if (parts.length !== 3) throw mfaError("mfa_secret_invalid", "stored MFA secret is not a valid ciphertext");
  const [iv, ciphertext, tag] = parts.map((p) => Buffer.from(p, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** RFC 6238 TOTP code for a secret at an epoch time (seconds). */
export function totpCode(secretBytes, { epochSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const counter = Math.floor(epochSeconds / MFA_TOTP_STEP_SECONDS);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", secretBytes).update(message).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const value =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(value % 10 ** MFA_TOTP_DIGITS).padStart(MFA_TOTP_DIGITS, "0");
}

function totpMatches(secretBytes, code, { epochSeconds = Math.floor(Date.now() / 1000), window = 1 } = {}) {
  const clean = String(code ?? "").trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const candidate = Buffer.from(clean, "utf8");
  for (let step = -window; step <= window; step += 1) {
    const expected = Buffer.from(
      totpCode(secretBytes, { epochSeconds: epochSeconds + step * MFA_TOTP_STEP_SECONDS }),
      "utf8",
    );
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) return true;
  }
  return false;
}

const BACKUP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newBackupCode() {
  let code = "";
  for (let i = 0; i < 8; i += 1) code += BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function normalizeBackupCode(code) {
  return String(code ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function mapEnrollment(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    memberId: row.member_id,
    status: row.status,
    required: row.required,
    lastVerifiedAt: row.last_verified_at,
    createdAt: row.created_at,
    backupCodesRemaining: Array.isArray(row.backup_codes_hash) ? row.backup_codes_hash.length : 0,
  };
}

async function getEnrollmentRow(client, orgId, memberId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_mfa_enrollments WHERE org_id = $1 AND member_id = $2",
    [orgId, memberId],
  );
  return row ?? null;
}

export async function getMfaEnrollment(client, orgId, memberId) {
  return mapEnrollment(await getEnrollmentRow(client, orgId, memberId));
}

export async function listMfaEnrollments(client, orgId) {
  const { rows } = await client.query(
    "SELECT * FROM reliability_mfa_enrollments WHERE org_id = $1 ORDER BY created_at DESC",
    [orgId],
  );
  return rows.map(mapEnrollment);
}

/**
 * Start enrollment: generates a fresh secret, stores ONLY the
 * ciphertext (status pending), returns the secret + otpauth URI
 * for ONE-TIME display. An active enrollment refuses re-enroll
 * (disable it first); a pending/disabled/cancelled one restarts.
 */
export async function beginMfaEnroll(client, orgId, memberId, { required = false } = {}) {
  const key = mfaKey();
  const existing = await getEnrollmentRow(client, orgId, memberId);
  if (existing && existing.status === "active") {
    throw mfaError("mfa_already_active", "MFA is already active for this member — disable it before re-enrolling");
  }
  const secretBytes = randomBytes(20);
  const secret = base32Encode(secretBytes);
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_mfa_enrollments (org_id, member_id, secret_ciphertext, backup_codes_hash, status, required)
     VALUES ($1, $2, $3, '[]'::jsonb, 'pending', $4)
     ON CONFLICT (org_id, member_id) DO UPDATE
       SET secret_ciphertext = EXCLUDED.secret_ciphertext,
           backup_codes_hash = '[]'::jsonb,
           status = 'pending',
           required = EXCLUDED.required,
           last_verified_at = NULL,
           updated_at = now()
     RETURNING *`,
    [orgId, memberId, encryptSecret(key, secretBytes), required],
  );
  const otpauthUri =
    `otpauth://totp/Commerce:${encodeURIComponent(memberId)}` +
    `?secret=${secret}&issuer=Commerce&algorithm=SHA1&digits=6&period=30`;
  return { enrollment: mapEnrollment(row), secret, otpauthUri };
}

/**
 * Confirm enrollment with a TOTP code: verifies the code,
 * generates 8 backup codes, stores only their sha256 hashes,
 * status pending -> active. The backup codes are returned ONCE.
 */
export async function confirmMfaEnroll(client, orgId, memberId, { code } = {}) {
  const key = mfaKey();
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row) throw mfaError("mfa_enrollment_not_found", "no MFA enrollment exists for this member");
  if (row.status !== "pending") {
    throw mfaError("mfa_enrollment_not_pending", `only a pending enrollment can be confirmed (status is ${row.status})`);
  }
  const secretBytes = decryptSecret(key, row.secret_ciphertext);
  if (!totpMatches(secretBytes, code)) throw mfaError("mfa_code_invalid", "that code does not match — check the authenticator app and try again");
  const backupCodes = Array.from({ length: MFA_BACKUP_CODE_COUNT }, () => newBackupCode());
  const hashes = backupCodes.map((c) => sha256Hex(normalizeBackupCode(c)));
  await walkMachine(client, "reliability_mfa_enrollments", "reliability_mfa_enrollments", row.id, "active");
  const { rows: [updated] } = await client.query(
    "UPDATE reliability_mfa_enrollments SET backup_codes_hash = $1::jsonb, last_verified_at = now(), updated_at = now() WHERE id = $2 RETURNING *",
    [JSON.stringify(hashes), row.id],
  );
  return { enrollment: mapEnrollment(updated), backupCodes };
}

/** Verify a TOTP code against the ACTIVE enrollment. */
export async function verifyMfaCode(client, orgId, memberId, { code } = {}) {
  const key = mfaKey();
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row || row.status !== "active") throw mfaError("mfa_not_active", "MFA is not active for this member");
  const secretBytes = decryptSecret(key, row.secret_ciphertext);
  if (!totpMatches(secretBytes, code)) throw mfaError("mfa_code_invalid", "that code does not match — check the authenticator app and try again");
  const { rows: [updated] } = await client.query(
    "UPDATE reliability_mfa_enrollments SET last_verified_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [row.id],
  );
  return { verified: true, enrollment: mapEnrollment(updated) };
}

/**
 * Verify a backup code against the ACTIVE enrollment. A matching
 * code is CONSUMED — removed from the stored hashes — so it can
 * never be used twice.
 */
export async function verifyBackupCode(client, orgId, memberId, { code } = {}) {
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row || row.status !== "active") throw mfaError("mfa_not_active", "MFA is not active for this member");
  const hash = sha256Hex(normalizeBackupCode(code));
  const hashes = Array.isArray(row.backup_codes_hash) ? row.backup_codes_hash : [];
  if (!hashes.includes(hash)) throw mfaError("mfa_code_invalid", "that backup code does not match or was already used");
  const remaining = hashes.filter((h) => h !== hash);
  const { rows: [updated] } = await client.query(
    "UPDATE reliability_mfa_enrollments SET backup_codes_hash = $1::jsonb, last_verified_at = now(), updated_at = now() WHERE id = $2 RETURNING *",
    [JSON.stringify(remaining), row.id],
  );
  return { verified: true, backupCode: true, enrollment: mapEnrollment(updated) };
}

/** Active -> disabled. Re-enable with reactivateMfa (code check). */
export async function disableMfa(client, orgId, memberId) {
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row) throw mfaError("mfa_enrollment_not_found", "no MFA enrollment exists for this member");
  await walkMachine(client, "reliability_mfa_enrollments", "reliability_mfa_enrollments", row.id, "disabled");
  return mapEnrollment({ ...row, status: "disabled" });
}

/** Disabled -> active, after a fresh TOTP code proves the app. */
export async function reactivateMfa(client, orgId, memberId, { code } = {}) {
  const key = mfaKey();
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row) throw mfaError("mfa_enrollment_not_found", "no MFA enrollment exists for this member");
  if (row.status !== "disabled") {
    throw mfaError("mfa_enrollment_not_disabled", `only a disabled enrollment can be reactivated (status is ${row.status})`);
  }
  const secretBytes = decryptSecret(key, row.secret_ciphertext);
  if (!totpMatches(secretBytes, code)) throw mfaError("mfa_code_invalid", "that code does not match — check the authenticator app and try again");
  await walkMachine(client, "reliability_mfa_enrollments", "reliability_mfa_enrollments", row.id, "active");
  const { rows: [updated] } = await client.query(
    "UPDATE reliability_mfa_enrollments SET last_verified_at = now(), updated_at = now() WHERE id = $1 RETURNING *",
    [row.id],
  );
  return { verified: true, enrollment: mapEnrollment(updated) };
}

/** Pending -> cancelled (abandon an unfinished enrollment). */
export async function cancelMfaEnroll(client, orgId, memberId) {
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row) throw mfaError("mfa_enrollment_not_found", "no MFA enrollment exists for this member");
  await walkMachine(client, "reliability_mfa_enrollments", "reliability_mfa_enrollments", row.id, "cancelled");
  return mapEnrollment({ ...row, status: "cancelled" });
}

/** Opt this owner in/out of MFA enforcement (per-owner opt-in). */
export async function setMfaRequired(client, orgId, memberId, required) {
  const row = await getEnrollmentRow(client, orgId, memberId);
  if (!row) throw mfaError("mfa_enrollment_not_found", "no MFA enrollment exists for this member");
  const { rows: [updated] } = await client.query(
    "UPDATE reliability_mfa_enrollments SET required = $1, updated_at = now() WHERE id = $2 RETURNING *",
    [required === true, row.id],
  );
  return mapEnrollment(updated);
}

/** True only when the member has an ACTIVE enrollment with required=true. */
export async function isMfaRequired(client, orgId, memberId) {
  const row = await getEnrollmentRow(client, orgId, memberId);
  return row?.status === "active" && row.required === true;
}
