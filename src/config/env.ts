import { z } from "zod";

/**
 * Environment configuration schema.
 *
 * The process fails fast at boot if any required variable is missing or
 * malformed, so a misconfigured deployment never starts half-working.
 * Values are never logged or included in error messages.
 */
const envSchema = z.object({
  /**
   * Numeric Telegram user id of the single authorised owner.
   * Kept as a string to avoid any numeric precision loss on large ids and
   * to make future multi-user support (a list of ids) a schema-only change.
   */
  TELEGRAM_OWNER_ID: z
    .string()
    .trim()
    .regex(/^\d+$/, "must be a numeric Telegram user id (digits only)"),

  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  /** Render assigns this automatically; default suits local development. */
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Parse and validate the environment.
 *
 * @param source - Environment source, injectable for tests.
 * @throws Error listing every invalid field (never the values themselves).
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join(".") : "env";
        return `${field} ${issue.message}`;
      })
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return result.data;
}
