// @botsteam-commerce/storefront — blog posts and guides.
//
// The storefront is PUBLIC: only status='published' posts are ever
// visible. A draft or archived post is a 404 to shoppers, exactly
// like a draft product. The body is plain text (a blank line starts
// a new paragraph); the renderer escapes it, so a post can never
// inject markup. Publishing sets published_at; unpublishing clears
// it, so the public list orders by the date the post actually went
// live. Transitions go through the seeded state machine pairs —
// the admin can only move a post along a legal edge.

import { postInsertSchema } from "@botsteam-commerce/commerce-core";

/** Published posts, newest live date first. */
export async function listPublishedPosts(client, storeId) {
  const { rows } = await client.query(
    `SELECT id, slug, title, published_at FROM posts
      WHERE store_id = $1 AND status = 'published'
      ORDER BY published_at DESC NULLS LAST, created_at DESC`,
    [storeId],
  );
  return rows;
}

/** One published post by slug — or null (drafts are 404s). */
export async function getPublishedPostBySlug(client, storeId, slug) {
  const { rows: [row] } = await client.query(
    `SELECT id, slug, title, body, published_at FROM posts
      WHERE store_id = $1 AND slug = $2 AND status = 'published'`,
    [storeId, slug],
  );
  return row ?? null;
}

/** Create a post. Always born 'draft' — publishing is a separate, audited step. */
export async function createPost(client, orgId, storeId, input) {
  const parsed = postInsertSchema.parse({ ...input, storeId });
  const { rows: [row] } = await client.query(
    `INSERT INTO posts (org_id, store_id, slug, title, body, status)
     VALUES ($1, $2, $3, $4, $5, 'draft') RETURNING id, slug, title, status`,
    [orgId, storeId, parsed.slug, parsed.title, parsed.body],
  );
  return row;
}

/**
 * Move a post along the machine. Returns the post, or null when the
 * edge does not exist (wrong state) or the post is not this org's.
 * Publishing stamps published_at; unpublishing back to draft clears it.
 */
export async function transitionPost(client, postId, toStatus) {
  const { rows: [post] } = await client.query(
    "SELECT id, status FROM posts WHERE id = $1",
    [postId],
  );
  if (!post) return null;
  const { rows: [edge] } = await client.query(
    "SELECT 1 FROM state_transitions WHERE entity = 'posts' AND from_status IS NOT DISTINCT FROM $1 AND to_status = $2",
    [post.status, toStatus],
  );
  if (!edge) return null;
  const { rows: [row] } = await client.query(
    `UPDATE posts SET status = $1, published_at = $2, updated_at = now() WHERE id = $3
     RETURNING id, slug, title, status, published_at`,
    [toStatus, toStatus === "published" ? new Date() : null, postId],
  );
  return row;
}
