// @botsteam-commerce/config — typed, fail-closed environment config.
//
// Money is OFF unless explicitly enabled WITH caps. Any unspecified money
// limit is blocked, never unlimited (master plan §0, §10.5; ADR-005).
// This module is the ONLY place that reads process.env directly.
// Errors list field names only — never values (no secrets in error text).

import { z } from "zod";

// Empty env values ("") count as absent, so a blank .env.example line
// does not fail URL validation.
const optionalUrl = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z.string().url().optional(),
);

const optionalString = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z.string().optional(),
);

export const configSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    BOTSTEAM_ENV: optionalString,
    PUBLIC_SITE_ORIGIN: optionalUrl,
    OWNER_CONSOLE_ORIGIN: optionalUrl,
    API_BASE_URL: optionalUrl,

    // Database — required, Postgres only. No default, no fallback.
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "DATABASE_URL must be a Postgres URL"),
    DATABASE_MIGRATION_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, "DATABASE_MIGRATION_URL must be a Postgres URL")
      .optional(),

    TEMPORAL_ADDRESS: optionalString,
    TEMPORAL_NAMESPACE: z.string().default("default"),
    TEMPORAL_TASK_QUEUE: z.string().default("commerce"),
    OBJECT_STORAGE_BUCKET: optionalString,
    OBJECT_STORAGE_REGION: optionalString,
    CACHE_URL: optionalString,

    // Payments — test mode by default; live mode needs a real provider.
    PAYMENT_PROVIDER: z.enum(["razorpay", "stripe", "none"]).default("none"),
    PAYMENT_TEST_MODE: z.stringbool().default(true),

    // Suppliers — all money movement OFF by default; sandbox only.
    SUPPLIER_REGISTRY_MODE: z.enum(["private"]).default("private"),
    SUPPLIER_CONNECTORS_ENABLED: z.stringbool().default(false),
    SUPPLIER_SANDBOX_ONLY: z.stringbool().default(true),
    SUPPLIER_BROWSER_AUTOMATION_ENABLED: z.stringbool().default(false),
    SUPPLIER_PURCHASES_ENABLED: z.stringbool().default(false),
    SUPPLIER_DEFAULT_SPEND_CAP_MINOR: z.coerce.number().int().min(0).default(0),
    CJ_SANDBOX_MODE: z.stringbool().default(true),
    CJ_WALLET_PURCHASES_ENABLED: z.stringbool().default(false),

    // AI / media budgets — zero by default.
    AI_MAX_DAILY_BUDGET_MINOR: z.coerce.number().int().min(0).default(0),
    MEDIA_MAX_DAILY_BUDGET_MINOR: z.coerce.number().int().min(0).default(0),

    // Marketing — ads OFF by default.
    AD_SPEND_ENABLED: z.stringbool().default(false),
    MAX_GLOBAL_AD_SPEND_DAILY_MINOR: z.coerce.number().int().min(0).default(0),

    // Global safety switches — all OFF by default.
    GLOBAL_MONEY_ACTIONS_ENABLED: z.stringbool().default(false),
    GLOBAL_AUTONOMY_ENABLED: z.stringbool().default(false),
    ALLOW_PRODUCTION_DEPLOY: z.stringbool().default(false),
    STORE_LAUNCH_CAP: z.coerce.number().int().min(0).default(0),
  })
  .superRefine((c, ctx) => {
    // Rule 1: supplier purchases need a real cap AND the global money switch.
    if (c.SUPPLIER_PURCHASES_ENABLED) {
      if (c.SUPPLIER_DEFAULT_SPEND_CAP_MINOR <= 0) {
        ctx.addIssue({
          code: "custom",
          path: ["SUPPLIER_DEFAULT_SPEND_CAP_MINOR"],
          message: "supplier purchases require a positive spend cap",
        });
      }
      if (!c.GLOBAL_MONEY_ACTIONS_ENABLED) {
        ctx.addIssue({
          code: "custom",
          path: ["GLOBAL_MONEY_ACTIONS_ENABLED"],
          message: "supplier purchases require GLOBAL_MONEY_ACTIONS_ENABLED",
        });
      }
    }
    // Rule 2: ad spend needs a positive daily cap.
    if (c.AD_SPEND_ENABLED && c.MAX_GLOBAL_AD_SPEND_DAILY_MINOR <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["MAX_GLOBAL_AD_SPEND_DAILY_MINOR"],
        message: "ad spend requires a positive daily cap",
      });
    }
    // Rule 3: CJ wallet purchases are a subset of supplier purchases.
    if (c.CJ_WALLET_PURCHASES_ENABLED && !c.SUPPLIER_PURCHASES_ENABLED) {
      ctx.addIssue({
        code: "custom",
        path: ["CJ_WALLET_PURCHASES_ENABLED"],
        message: "CJ wallet purchases require SUPPLIER_PURCHASES_ENABLED",
      });
    }
    // Rule 4: live payment mode needs a real provider.
    if (!c.PAYMENT_TEST_MODE && c.PAYMENT_PROVIDER === "none") {
      ctx.addIssue({
        code: "custom",
        path: ["PAYMENT_PROVIDER"],
        message: "live payment mode requires a payment provider",
      });
    }
  });

/**
 * Parse and validate an env object (defaults to process.env).
 * @throws {Error} listing only the invalid field names, never values.
 */
export function loadConfig(env = process.env) {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((i) => i.path.join(".") || "(root)"))];
    throw new Error(`Invalid configuration: ${fields.join(", ")}`);
  }
  return result.data;
}
