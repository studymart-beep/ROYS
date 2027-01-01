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

  /** Bot API token from @BotFather. Structural check only; never logged. */
  TELEGRAM_BOT_TOKEN: z
    .string()
    .regex(/^\d+:[A-Za-z0-9_-]{20,}$/, "must be a Telegram bot token"),

  /**
   * Shared secret for the X-Telegram-Bot-Api-Secret-Token header, sent by
   * Telegram when the webhook is registered with `secret_token`.
   * Charset is Telegram's: A-Z a-z 0-9 _ - (1-256 chars; we require 16+).
   */
  TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{16,256}$/, {
    message:
      "must be 16-256 characters of A-Za-z0-9_- (generate with: openssl rand -base64 32 | tr '+/' '-_')",
  }),

  /**
   * Public https base URL of this service (e.g. https://roys-backend.onrender.com).
   * Only needed by the one-time webhook registration script.
   */
  PUBLIC_BASE_URL: z
    .string()
    .trim()
    .regex(/^https:\/\/[^\s/]+(\/[^\s]*)?$/, "must be an https:// URL")
    .optional(),

  /**
   * Gemini API key from Google AI Studio. Structural check only; the value
   * is never logged, never written to disk and only ever sent to Google's
   * own API endpoint.
   *
   * Google issues two key shapes (https://ai.google.dev/gemini-api/docs/api-key):
   * - standard keys:    "AIza" + ~35 base64url chars (39 chars total)
   * - authorization keys: "AQ." + base64url body; these are the default for
   *   keys created in AI Studio since 2026-05-28 and authenticate as a
   *   bound service account. The body is passed through to Google untouched,
   *   so only the prefix, charset and a minimum length are checked here.
   *
   * Leading/trailing whitespace is stripped first: pasted keys often carry a
   * trailing newline, which would otherwise fail validation.
   */
  GEMINI_API_KEY: z
    .string()
    .trim()
    .regex(/^(?:AIza[A-Za-z0-9_-]{33,40}|AQ\.[A-Za-z0-9._-]{20,})$/, {
      message:
        "must be a Gemini API key: standard 'AIza...' (39 chars) or authorization 'AQ....' (from https://aistudio.google.com/apikey)",
    }),

  /**
   * Gemini model id. Verified against the official model docs at the time
   * of writing; default is the recommended all-round model with function
   * calling support. Override to trade intelligence for cost/speed.
   */
  GEMINI_MODEL: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "must be a Gemini model id")
    .default("gemini-helium"),

  /**
   * Upper bound of persisted conversation messages per chat. Oldest turns
   * are dropped first, bounding token usage and memory.
   */
  CONVERSATION_MAX_MESSAGES: z.coerce
    .number()
    .int()
    .min(2)
    .max(1000)
    .default(40),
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
