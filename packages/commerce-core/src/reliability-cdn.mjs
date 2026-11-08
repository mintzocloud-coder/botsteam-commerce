// @botsteam-commerce/commerce-core — Wave 0066: CDN config +
// invalidation log + cache-class resolution (Blueprint §26/§55).
//
// Provider-agnostic: provider 'none' means no CDN is connected.
// An invalidation is NEVER claimed as delivered when no provider is
// connected — it is recorded as 'not_connected' with a named reason.
// A real completion only happens when the optional `invalidator`
// function (injected by the caller / tests) succeeds; without one a
// configured provider records 'failed' with reason
// 'cdn_invalidator_not_configured'. No live CDN account exists, so
// no vendor SDK is called here.
//
// Cache classes by path (used by the storefront's public-cache rule):
//   media — /icons/* and image/asset extensions
//   feeds — /sitemap.xml, /robots.txt, /manifest.webmanifest, /.well-known/*
//   pages — everything else public
// When a CDN config is enabled, max-age comes from its cache_rules
// ({pages_seconds, media_seconds, feeds_seconds}); defaults are 60s
// pages / 3600s media + feeds. When no config is enabled the
// storefront keeps its existing rule (60s pages) — this module
// returns null for the seconds in that case.
//
// Conventions: functions take (client, orgId, ...) first, never
// BEGIN/COMMIT, errors are Error objects with a `.code` property.
// Unknowns stay unknown (null + named reason).

import { z } from "zod";
import { walkMachine } from "./ai-manager.mjs";

function cdnError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const CDN_CACHE_CLASSES = ["pages", "media", "feeds"];
export const CDN_DEFAULT_SECONDS = { pages: 60, media: 3600, feeds: 3600 };

const cacheRulesSchema = z.object({
  pages_seconds: z.number().int().min(0).max(31536000).optional(),
  media_seconds: z.number().int().min(0).max(31536000).optional(),
  feeds_seconds: z.number().int().min(0).max(31536000).optional(),
}).strict().optional().default({});

const saveCdnConfigSchema = z.object({
  provider: z.string().trim().min(1).max(100).optional().default("none"),
  origin: z.string().trim().min(1).max(500).nullable().optional(),
  enabled: z.boolean().optional().default(false),
  cacheRules: cacheRulesSchema,
});

/** Path -> cache class: media, feeds, or pages. */
export function cacheClassForPath(pathname) {
  const path = typeof pathname === "string" ? pathname : "/";
  if (path.startsWith("/icons/") || /\.(png|jpe?g|webp|gif|svg|ico|css|js|woff2?|ttf)$/i.test(path)) return "media";
  if (path === "/sitemap.xml" || path === "/robots.txt" || path === "/manifest.webmanifest" || path.startsWith("/.well-known/")) return "feeds";
  return "pages";
}

function cdnSecondsFor(rules, cacheClass) {
  const configured = rules?.[`${cacheClass}_seconds`];
  if (Number.isInteger(configured)) return configured;
  return CDN_DEFAULT_SECONDS[cacheClass];
}

/**
 * Max-age seconds for a public path under this config, or null when
 * the config is absent / disabled (caller keeps its existing rule).
 */
export function cdnCacheSeconds(config, pathname) {
  if (!config || config.enabled !== true) return null;
  return cdnSecondsFor(config.cacheRules ?? {}, cacheClassForPath(pathname));
}

function toConfig(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    provider: row.provider,
    origin: row.origin,
    enabled: row.enabled,
    cacheRules: row.cache_rules ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toInvalidation(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    path: row.path,
    status: row.status,
    reason: row.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The org's CDN config, or null when never configured. */
export async function getCdnConfig(client, orgId) {
  const { rows: [row] } = await client.query(
    "SELECT * FROM reliability_cdn_configs WHERE org_id = $1",
    [orgId],
  );
  return toConfig(row);
}

/** Upsert the org's CDN config (one row per org). */
export async function saveCdnConfig(client, orgId, input) {
  const parsed = saveCdnConfigSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw cdnError("cdn_bad_config", `${first.path.join(".")}: ${first.message}`);
  }
  const { provider, origin, enabled, cacheRules } = parsed.data;
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_cdn_configs (org_id, provider, origin, enabled, cache_rules)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (org_id) DO UPDATE
       SET provider = EXCLUDED.provider, origin = EXCLUDED.origin,
           enabled = EXCLUDED.enabled, cache_rules = EXCLUDED.cache_rules,
           updated_at = now()
     RETURNING *`,
    [orgId, provider, origin ?? null, enabled, JSON.stringify(cacheRules ?? {})],
  );
  return toConfig(row);
}

/**
 * Request a CDN invalidation for a path. The row starts 'requested'
 * and moves by the machine (requested -> completed / failed /
 * not_connected). No provider connected (or config disabled) ->
 * 'not_connected', never claimed as delivered. A configured provider
 * completes only when the injected `invalidator` fn succeeds; with
 * no invalidator wired the row is 'failed' with a named reason.
 */
export async function requestInvalidation(client, orgId, { path, invalidator = null } = {}) {
  if (typeof path !== "string" || path.trim().length < 1 || path.trim().length > 500) {
    throw cdnError("cdn_bad_path", "path must be 1–500 characters");
  }
  if (invalidator !== null && typeof invalidator !== "function") {
    throw cdnError("cdn_bad_invalidator", "invalidator must be a function or null");
  }
  const config = await getCdnConfig(client, orgId);
  const { rows: [row] } = await client.query(
    `INSERT INTO reliability_cdn_invalidations (org_id, path, status)
     VALUES ($1, $2, 'requested') RETURNING *`,
    [orgId, path.trim()],
  );
  const id = row.id;
  const finish = async (to, reason) => {
    await walkMachine(client, "reliability_cdn_invalidations", "reliability_cdn_invalidations", id, to);
    if (reason) {
      await client.query("UPDATE reliability_cdn_invalidations SET reason = $1 WHERE id = $2", [reason, id]);
    }
    const { rows: [done] } = await client.query("SELECT * FROM reliability_cdn_invalidations WHERE id = $1", [id]);
    return toInvalidation(done);
  };
  if (!config || config.provider === "none") {
    return finish("not_connected", "cdn_provider_none: no CDN provider is configured, so nothing was invalidated");
  }
  if (!config.enabled) {
    return finish("not_connected", "cdn_disabled: the CDN config is disabled, so nothing was invalidated");
  }
  if (!invalidator) {
    return finish("failed", "cdn_invalidator_not_configured: a provider is configured but no invalidation hook is wired for it");
  }
  try {
    await invalidator({ path: path.trim(), provider: config.provider, origin: config.origin });
  } catch (err) {
    return finish("failed", `cdn_invalidation_failed: ${err?.message ?? "the provider invalidation failed"}`.slice(0, 500));
  }
  return finish("completed", null);
}

/** Invalidation log, newest first. */
export async function listInvalidations(client, orgId, { limit = 20 } = {}) {
  const perPage = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 20));
  const { rows } = await client.query(
    `SELECT id, org_id, path, status, reason, created_at::text AS created_at, updated_at::text AS updated_at
       FROM reliability_cdn_invalidations WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [orgId, perPage],
  );
  return rows.map(toInvalidation);
}
