// @botsteam-commerce/commerce-core — Notification sender (Wave 0060,
// Blueprint §61/§69 reorder).
//
// Outbound messages (email first; sms/whatsapp are channels for later
// providers). The sender abstraction has two providers:
//
// - `test`: records the message as sent and NEVER actually sends.
// - `email`: the real provider, behind vault:// credentials ONLY. No
//   email transport (SMTP / SES / API client) is built in this wave,
//   so an email row stays queued even when a provider row is
//   connected — flush counts it in skippedNeedsCredential and never
//   claims a send it did not make. Connecting a real provider is
//   Harshal's step (auth lives in notification_providers as a
//   vault:// ref; the secret itself is never stored).
//
// Idempotency: UNIQUE (org_id, idempotency_key) — the same key queues
// one row and records one send attempt, never two sends.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

function notificationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const NOTIFICATION_CHANNELS = ["email", "sms", "whatsapp"];
export const NOTIFICATION_PROVIDERS = ["test", "email"];
export const NOTIFICATION_STATUSES = ["queued", "sent", "failed"];

const queueNotificationSchema = z.object({
  channel: z.enum(NOTIFICATION_CHANNELS).default("email"),
  template: z.string().trim().min(1).max(200),
  recipient: z.string().trim().min(1).max(320),
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(200),
  storeId: z.string().uuid().nullable().optional(),
  provider: z.enum(NOTIFICATION_PROVIDERS).default("test"),
});

const connectProviderSchema = z.object({
  channel: z.enum(NOTIFICATION_CHANNELS),
  provider: z.enum(NOTIFICATION_PROVIDERS),
  authRef: z.string().trim().min(1).nullable().optional(),
  config: z.record(z.string(), z.unknown()).default({}),
});

const listNotificationsSchema = z.object({
  storeId: z.string().uuid().nullable().optional(),
  status: z.enum(NOTIFICATION_STATUSES).nullable().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

const flushQueueSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
});

/**
 * Queue one outbound notification. Idempotent on (org_id,
 * idempotency_key): the same key returns the existing row, never a
 * second row. Channel defaults 'email', provider defaults 'test'.
 */
export async function queueNotification(client, orgId, input) {
  const { channel, template, recipient, payload, idempotencyKey, storeId, provider } =
    queueNotificationSchema.parse(input ?? {});
  const { rows: [inserted] } = await client.query(
    `INSERT INTO notifications (org_id, store_id, channel, provider, template, recipient, payload, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING
     RETURNING id, status`,
    [orgId, storeId ?? null, channel, provider, template, recipient, JSON.stringify(payload), idempotencyKey],
  );
  if (inserted) return { id: inserted.id, status: inserted.status };
  const { rows: [existing] } = await client.query(
    "SELECT id, status FROM notifications WHERE org_id = $1 AND idempotency_key = $2",
    [orgId, idempotencyKey],
  );
  return { id: existing.id, status: existing.status };
}

/**
 * Flush the queued outbox, oldest first. Provider 'test' rows are
 * marked sent (sent_at = now) and nothing is sent externally.
 * Provider 'email' rows stay queued and count as
 * skippedNeedsCredential when no connected provider row exists for
 * (org, email) — fail closed, never send without a connected
 * provider. No real email is ever sent by this function: the email
 * transport is not built in this wave, so even a connected provider
 * row leaves the row queued until a transport lands.
 */
export async function flushNotificationQueue(client, orgId, input = {}) {
  const { limit } = flushQueueSchema.parse(input ?? {});
  const { rows: queued } = await client.query(
    `SELECT id, channel, provider FROM notifications
     WHERE org_id = $1 AND status = 'queued'
     ORDER BY created_at ASC LIMIT $2 FOR UPDATE SKIP LOCKED`,
    [orgId, limit],
  );
  const result = { attempted: queued.length, sent: 0, failed: 0, skippedNeedsCredential: 0 };
  for (const row of queued) {
    if (row.provider === "test") {
      await walkMachine(client, "notifications", "notifications", row.id, "sent");
      await client.query("UPDATE notifications SET sent_at = now() WHERE id = $1", [row.id]);
      result.sent += 1;
      continue;
    }
    // Real provider: only a connected provider row may send, and
    // there is no email transport in this wave — leave queued.
    const { rows: [connected] } = await client.query(
      `SELECT id FROM notification_providers
       WHERE org_id = $1 AND channel = $2 AND provider = $3 AND status = 'connected' LIMIT 1`,
      [orgId, row.channel, row.provider],
    );
    void connected;
    result.skippedNeedsCredential += 1;
  }
  return result;
}

/** List notifications for the admin outbox page, newest first. */
export async function listNotifications(client, orgId, input = {}) {
  const { storeId, status, limit } = listNotificationsSchema.parse(input ?? {});
  const conditions = ["org_id = $1"];
  const params = [orgId];
  if (storeId) {
    params.push(storeId);
    conditions.push(`store_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await client.query(
    `SELECT id, org_id, store_id, channel, provider, template, recipient, payload,
            status, idempotency_key, error, sent_at, created_at, updated_at
     FROM notifications WHERE ${conditions.join(" AND ")}
     ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/**
 * Connect (or re-connect) a notification provider. authRef must be
 * NULL or a vault:// ref — a plaintext credential is refused with
 * code `notification_plaintext_credential_refused` and never stored.
 * The provider row walks the status machine to 'connected'
 * (disconnected -> connected, or error -> disconnected -> connected).
 */
export async function connectNotificationProvider(client, orgId, input) {
  const { channel, provider, authRef, config } = connectProviderSchema.parse(input ?? {});
  if (authRef !== null && authRef !== undefined && !authRef.startsWith("vault://")) {
    throw notificationError(
      "notification_plaintext_credential_refused",
      "auth_ref must be a vault:// ref — a plaintext credential is never stored",
    );
  }
  const { rows: [inserted] } = await client.query(
    `INSERT INTO notification_providers (org_id, channel, provider, auth_ref, config)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id, channel, provider) DO NOTHING
     RETURNING *`,
    [orgId, channel, provider, authRef ?? null, JSON.stringify(config)],
  );
  let row = inserted;
  if (!row) {
    const { rows: [existing] } = await client.query(
      "SELECT * FROM notification_providers WHERE org_id = $1 AND channel = $2 AND provider = $3",
      [orgId, channel, provider],
    );
    row = existing;
  }
  if (row.status === "error") {
    await walkMachine(client, "notification_providers", "notification_providers", row.id, "disconnected");
    row = { ...row, status: "disconnected" };
  }
  if (row.status === "disconnected") {
    await walkMachine(client, "notification_providers", "notification_providers", row.id, "connected");
  }
  const { rows: [updated] } = await client.query(
    `UPDATE notification_providers
     SET auth_ref = $1, config = $2::jsonb, connected_at = now(), updated_at = now()
     WHERE id = $3 RETURNING *`,
    [authRef ?? null, JSON.stringify(config), row.id],
  );
  return updated;
}

/**
 * The connected provider for a channel, or
 * `{ status: 'needs_credential' }` when none is connected.
 */
export async function getNotificationProviderStatus(client, orgId, { channel }) {
  const parsed = z.object({ channel: z.enum(NOTIFICATION_CHANNELS) }).parse({ channel });
  const { rows: [row] } = await client.query(
    `SELECT * FROM notification_providers
     WHERE org_id = $1 AND channel = $2 AND status = 'connected'
     ORDER BY (provider = 'email') DESC, created_at DESC LIMIT 1`,
    [orgId, parsed.channel],
  );
  if (!row) return { status: "needs_credential" };
  return row;
}
