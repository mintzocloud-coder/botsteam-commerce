// @botsteam-commerce/api — site revision capture/apply/publish/rollback.
//
// Pure DB functions: the caller supplies a pg client inside a
// transaction (the API handlers run them in withOrgTx; tests run
// them in asOrg). A revision is an immutable snapshot of a store's
// whole site content — every theme and every page with its blocks.
// Revisions are append-only: publish applies a draft's snapshot to
// the live tables, and a rollback creates a NEW revision copying
// an older snapshot and publishes it at once. The old revisions
// stay as the audit trail.
//
// Errors: not-found returns null; wrong-state throws an Error with
// a machine-readable `code` the router translates to HTTP.

import { siteRevisionSnapshotSchema } from "@botsteam-commerce/commerce-core";

/** Capture the store's whole site content as a snapshot object. */
export async function captureSnapshot(client, orgId, storeId) {
  const { rows: themes } = await client.query(
    "SELECT name, tokens, is_active FROM themes WHERE org_id = $1 AND store_id = $2 ORDER BY name ASC",
    [orgId, storeId],
  );
  const { rows: pages } = await client.query(
    "SELECT id, slug, title, status FROM pages WHERE org_id = $1 AND store_id = $2 ORDER BY slug ASC",
    [orgId, storeId],
  );
  const snapshot = {
    themes: themes.map((t) => ({ name: t.name, tokens: t.tokens, isActive: t.is_active })),
    pages: [],
  };
  for (const page of pages) {
    const { rows: blocks } = await client.query(
      "SELECT type, position, settings FROM page_blocks WHERE org_id = $1 AND page_id = $2 ORDER BY position ASC",
      [orgId, page.id],
    );
    snapshot.pages.push({
      slug: page.slug,
      title: page.title,
      status: page.status,
      blocks: blocks.map((b) => ({ type: b.type, position: b.position, settings: b.settings })),
    });
  }
  return siteRevisionSnapshotSchema.parse(snapshot);
}

/** Apply a snapshot to the live tables: replace the store's themes,
 *  pages and blocks in one transaction. Pages are inserted as drafts
 *  and then walked to their snapshot status through the machine
 *  (draft -> published / draft -> archived are legal; the trigger
 *  refuses anything else). */
export async function applySnapshot(client, orgId, storeId, snapshot) {
  const parsed = siteRevisionSnapshotSchema.parse(snapshot);
  await client.query(
    "DELETE FROM page_blocks WHERE org_id = $1 AND page_id IN (SELECT id FROM pages WHERE org_id = $1 AND store_id = $2)",
    [orgId, storeId],
  );
  await client.query("DELETE FROM pages WHERE org_id = $1 AND store_id = $2", [orgId, storeId]);
  await client.query("DELETE FROM themes WHERE org_id = $1 AND store_id = $2", [orgId, storeId]);
  for (const theme of parsed.themes) {
    await client.query(
      "INSERT INTO themes (org_id, store_id, name, tokens, is_active) VALUES ($1, $2, $3, $4::jsonb, $5)",
      [orgId, storeId, theme.name, JSON.stringify(theme.tokens), theme.isActive],
    );
  }
  for (const page of parsed.pages) {
    const { rows: [row] } = await client.query(
      "INSERT INTO pages (org_id, store_id, slug, title, status) VALUES ($1, $2, $3, $4, 'draft') RETURNING id",
      [orgId, storeId, page.slug, page.title],
    );
    for (const block of page.blocks) {
      await client.query(
        "INSERT INTO page_blocks (org_id, page_id, type, position, settings) VALUES ($1, $2, $3, $4, $5::jsonb)",
        [orgId, row.id, block.type, block.position, JSON.stringify(block.settings)],
      );
    }
    if (page.status !== "draft") {
      await client.query("UPDATE pages SET status = $1 WHERE id = $2", [page.status, row.id]);
    }
  }
}

/** Create a draft revision. Without an explicit snapshot the
 *  snapshot is captured from the store's current live content;
 *  a rollback passes the target revision's snapshot instead. */
export async function createRevision(client, orgId, storeId, { note, createdBy, snapshot: given } = {}) {
  // Lock the store row so two concurrent creates cannot take the
  // same next revision number.
  await client.query("SELECT id FROM stores WHERE id = $1 FOR UPDATE", [storeId]);
  const snapshot = given ? siteRevisionSnapshotSchema.parse(given) : await captureSnapshot(client, orgId, storeId);
  const { rows: [row] } = await client.query(
    "SELECT COALESCE(MAX(revision_number), 0) + 1 AS n FROM site_revisions WHERE store_id = $1",
    [storeId],
  );
  const { rows: [rev] } = await client.query(
    "INSERT INTO site_revisions (org_id, store_id, revision_number, status, snapshot, note, created_by) VALUES ($1, $2, $3, 'draft', $4::jsonb, $5, $6) RETURNING id, revision_number, status, note, published_at, created_at",
    [orgId, storeId, row.n, JSON.stringify(snapshot), note ?? null, createdBy ?? null],
  );
  return { ...rev, snapshot };
}

/** Publish a draft revision: supersede the live one, apply the
 *  snapshot to the live tables, mark this one published. */
export async function publishRevision(client, orgId, storeId, revisionId) {
  const { rows: [rev] } = await client.query(
    "SELECT id, revision_number, status, snapshot FROM site_revisions WHERE org_id = $1 AND store_id = $2 AND id = $3",
    [orgId, storeId, revisionId],
  );
  if (!rev) return null;
  if (rev.status !== "draft") {
    const err = new Error("only a draft revision can be published");
    err.code = "revision_not_draft";
    throw err;
  }
  await client.query(
    "UPDATE site_revisions SET status = 'superseded', updated_at = now() WHERE store_id = $1 AND status = 'published'",
    [storeId],
  );
  await applySnapshot(client, orgId, storeId, rev.snapshot);
  const { rows: [out] } = await client.query(
    "UPDATE site_revisions SET status = 'published', published_at = now(), updated_at = now() WHERE id = $1 RETURNING id, revision_number, status, note, published_at, created_at",
    [rev.id],
  );
  return { ...out, snapshot: rev.snapshot };
}

/** Roll back to a published or superseded revision: create a new
 *  revision copying its snapshot and publish it at once. */
export async function rollbackRevision(client, orgId, storeId, revisionId, { createdBy } = {}) {
  const { rows: [rev] } = await client.query(
    "SELECT id, revision_number, status, snapshot FROM site_revisions WHERE org_id = $1 AND store_id = $2 AND id = $3",
    [orgId, storeId, revisionId],
  );
  if (!rev) return null;
  if (rev.status !== "published" && rev.status !== "superseded") {
    const err = new Error("only a published or superseded revision can be rolled back to");
    err.code = "revision_not_rollbackable";
    throw err;
  }
  const created = await createRevision(client, orgId, storeId, {
    note: `Rollback to revision ${rev.revision_number}`,
    createdBy,
    snapshot: rev.snapshot,
  });
  return publishRevision(client, orgId, storeId, created.id);
}
