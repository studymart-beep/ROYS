import { z } from "zod";

/**
 * Legacy Supabase service_role keys are JWTs (three base64url segments). New
 * Supabase projects issue `sb_secret_...` keys instead. Publishable/anon keys
 * are public and must never be used as backend credentials.
 */
function isLegacyServiceRoleJwt(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 3) return false;
  if (!parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) return false;

  try {
    const payload = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ) as unknown;
    return (
      typeof payload === "object" &&
      payload !== null &&
      (payload as { role?: unknown }).role === "service_role"
    );
  } catch {
    return false;
  }
}

function isValidSupabaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      (url.pathname === "" || url.pathname === "/") &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

const supabaseUrlSchema = z
  .string()
  .trim()
  .min(1, "is required")
  .refine(
    isValidSupabaseUrl,
    "must be an https:// Supabase project URL (for example https://<ref>.supabase.co)",
  )
  .transform((value) => value.replace(/\/+$/, ""));

const supabaseServiceRoleKeySchema = z
  .string()
  .trim()
  .min(1, "is required")
  .superRefine((value, ctx) => {
    if (value.startsWith("sb_secret_")) {
      if (/^sb_secret_[A-Za-z0-9_-]{16,}$/.test(value)) return;
      ctx.addIssue({
        code: "custom",
        message: "must be a valid Supabase secret key (sb_secret_...)",
      });
      return;
    }

    if (value.startsWith("sb_publishable_")) {
      ctx.addIssue({
        code: "custom",
        message:
          "must be a backend secret/service-role key, not a public publishable key",
      });
      return;
    }

    if (value.startsWith("eyJ") && isLegacyServiceRoleJwt(value)) {
      return;
    }

    ctx.addIssue({
      code: "custom",
      message:
        "must be a Supabase service-role/secret key (sb_secret_... or a legacy service_role JWT; anon/public keys are rejected)",
    });
  });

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
   * Public base URL injected automatically by Render for web services.
   * Used by the in-process self keep-alive to ping /healthz every 5 minutes
   * so the Free plan instance does not spin down between Telegram messages.
   */
  RENDER_EXTERNAL_URL: z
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
   * Optional preferred Gemini model id. This is only a ranking hint for the
   * dynamic multi-model engine, which discovers every free-tier-eligible
   * model available to the configured project and fails over automatically.
   * It is never a single point of failure and is not required at boot.
   */
  GEMINI_MODEL: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "must be a Gemini model id")
    .optional(),

  /**
   * Optional Tavily API key for real web search. When absent, search_web
   * reports honestly that web search is not configured and invents nothing.
   * Website research on known public URLs works without this key.
   */
  TAVILY_API_KEY: z
    .string()
    .trim()
    .min(8, "must be a Tavily API key")
    .max(256, "must be a Tavily API key")
    .optional(),

  /**
   * Supabase project URL (https://<project-ref>.supabase.co). Backend-only;
   * used with the service-role/secret key below for persistent storage.
   */
  SUPABASE_URL: supabaseUrlSchema,

  /**
   * Supabase service-role/secret key. Grants privileged backend access and
   * bypasses RLS, so it is only ever held by the server process - never sent
   * to Telegram, Gemini or logs.
   */
  SUPABASE_SERVICE_ROLE_KEY: supabaseServiceRoleKeySchema,

  /**
   * Upper bound of persisted conversation messages per chat loaded into
   * Gemini context. The database retains history; queries return the most
   * recent N messages, bounding token usage without deleting old records.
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
