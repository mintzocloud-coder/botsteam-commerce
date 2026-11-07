// @botsteam-commerce/api — announcement bar (Master Spec Phase 1 slice 2).
//
// Pure DB functions: the caller supplies a pg client inside a
// transaction (the API handlers run them in withOrgTx; tests run
// them in asOrg). An announcement is the owner's words on the
// shell's bar — published AND inside its window to render. The
// storefront, not the API, decides visibility (window + dismissal
// cookie); the API only manages the content and its lifecycle.
//
// Errors: not-found returns null; wrong-state throws an Error with
// a machine-readable `code` the router translates to HTTP.

import { announcementInsertSchema } from "@botsteam-commerce/commerce-core";

const ANNOUNCEMENT_COLUMNS =
  "id, org_id, store_id, message, cta_label, cta_href, starts_at, ends_at, status, sort_order, created_at, updated_at";

function toAnnouncement(row) {
  if (!row) return null;
  return {
    id: row.id,
    org_id: row.org_id,
    store_id: row.store_id,
    message: row.message,
    cta_label: row.cta_label,
    cta_href: row.cta_href,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    status: row.status,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Create an announcement (draft). */
export async function createAnnouncement(client, input) {
  const parsed = announcementInsertSchema.parse(input);
  const { rows: [row] } = await client.query(
    `INSERT INTO announcements (org_id, store_id, message, cta_label, cta_href, starts_at, ends_at, status, sort_order)
     VALUES ((SELECT org_id FROM stores WHERE id = $1), $1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING ${ANNOUNCEMENT_COLUMNS}`,
    [
      parsed.storeId,
      parsed.message,
      parsed.ctaLabel ?? null,
      parsed.ctaHref ?? null,
      parsed.startsAt ?? null,
      parsed.endsAt ?? null,
      parsed.status,
      parsed.sortOrder,
    ],
  );
  return toAnnouncement(row);
}

/** List a store's announcements, newest first. */
export async function listAnnouncements(client, { orgId, storeId }) {
  const { rows } = await client.query(
    `SELECT ${ANNOUNCEMENT_COLUMNS} FROM announcements WHERE org_id = $1 AND store_id = $2 ORDER BY sort_order ASC, created_at DESC`,
    [orgId, storeId],
  );
  return rows.map(toAnnouncement);
}

/** One announcement by id (store-scoped). */
export async function getAnnouncement(client, { orgId, storeId, announcementId }) {
  const { rows: [row] } = await client.query(
    `SELECT ${ANNOUNCEMENT_COLUMNS} FROM announcements WHERE org_id = $1 AND store_id = $2 AND id = $3`,
    [orgId, storeId, announcementId],
  );
  return toAnnouncement(row);
}

/** Walk an announcement through the machine (draft -> published). */
export async function publishAnnouncement(client, { orgId, storeId, announcementId }) {
  const announcement = await getAnnouncement(client, { orgId, storeId, announcementId });
  if (!announcement) return null;
  if (announcement.status !== "draft") {
    throw coded("announcement_not_draft", "only a draft announcement can be published");
  }
  const { rows: [row] } = await client.query(
    `UPDATE announcements SET status = 'published', updated_at = now() WHERE id = $1 RETURNING ${ANNOUNCEMENT_COLUMNS}`,
    [announcementId],
  );
  return toAnnouncement(row);
}

/** Walk an announcement back (published -> draft). */
export async function unpublishAnnouncement(client, { orgId, storeId, announcementId }) {
  const announcement = await getAnnouncement(client, { orgId, storeId, announcementId });
  if (!announcement) return null;
  if (announcement.status !== "published") {
    throw coded("announcement_not_published", "only a published announcement can be unpublished");
  }
  const { rows: [row] } = await client.query(
    `UPDATE announcements SET status = 'draft', updated_at = now() WHERE id = $1 RETURNING ${ANNOUNCEMENT_COLUMNS}`,
    [announcementId],
  );
  return toAnnouncement(row);
}
