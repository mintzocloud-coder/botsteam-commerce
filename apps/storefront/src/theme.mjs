// @botsteam-commerce/storefront — theme tokens.
//
// A store's look is data: the active theme's tokens, resolved with
// the built-in defaults for anything the theme leaves out (and for
// a store with no active theme at all). The tokens are validated by
// the Zod schema in commerce-core, so a stored theme can never
// produce an invalid color or a missing font at render time.
import { themeTokensSchema } from "@botsteam-commerce/commerce-core";

export const DEFAULT_TOKENS = {
  colors: { background: "#ffffff", surface: "#f7f7f7", text: "#1a1a1a", muted: "#6b7280", primary: "#111827", accent: "#2563eb" },
  fonts: { body: "system-ui, sans-serif", heading: "system-ui, sans-serif" },
  spacing: { radius: "8px", containerMaxWidth: 1200 },
};

/**
 * Load the store's active theme (null when none is active).
 * Runs on a client that already has the store's org set.
 */
export async function getActiveTheme(client, orgId, storeId) {
  const { rows } = await client.query(
    "SELECT id, name, tokens FROM themes WHERE org_id = $1 AND store_id = $2 AND is_active ORDER BY created_at DESC LIMIT 1",
    [orgId, storeId],
  );
  return rows[0] ?? null;
}

/**
 * Resolve the tokens a render uses: the theme's tokens merged over
 * the built-in defaults, then validated — so a theme that leaves
 * anything out (including the wizard's empty-tokens default theme)
 * still renders, while an invalid value (a non-hex color) still
 * fails. No theme at all means the defaults.
 */
export function resolveTokens(theme) {
  const t = theme?.tokens ?? {};
  return themeTokensSchema.parse({
    colors: { ...DEFAULT_TOKENS.colors, ...(t.colors ?? {}) },
    fonts: { ...DEFAULT_TOKENS.fonts, ...(t.fonts ?? {}) },
    spacing: { ...DEFAULT_TOKENS.spacing, ...(t.spacing ?? {}) },
  });
}
