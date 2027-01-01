import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { throwIfDatabaseError } from "./errors.js";
import { withDatabaseRetry, type RetryConfig } from "./retry.js";

/**
 * Backend-only Supabase client.
 *
 * The service-role/secret key is supplied only by server environment
 * variables. Auth session persistence and URL detection are disabled because
 * ROYS never acts as a browser/user session.
 */
export type RoysDatabase = SupabaseClient;

export const DEFAULT_DB_TIMEOUT_MS = 8_000;

export interface SupabaseDatabaseOptions {
  url: string;
  serviceRoleKey: string;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createSupabaseDatabase(
  options: SupabaseDatabaseOptions,
): RoysDatabase {
  const timeoutMs = options.timeoutMs ?? DEFAULT_DB_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("timeoutMs must be a positive integer");
  }

  try {
    return createClient(options.url, options.serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      db: { timeout: timeoutMs },
      ...(options.fetchImpl ? { global: { fetch: options.fetchImpl } } : {}),
    });
  } catch (error) {
    console.error("DEBUG_CREATE_CLIENT", process.version);
    console.error(error instanceof Error ? error.stack : error);
    throw error;
  }
}

/**
 * Startup connectivity/schema probe. Callers should log failures and keep
 * serving: a transient database outage must not crash the webhook process,
 * and the handler reports database failures honestly per request.
 */
export async function checkDatabaseConnection(
  db: RoysDatabase,
  retry: RetryConfig = {},
): Promise<void> {
  await withDatabaseRetry(
    async () => {
      const result = await db
        .from("conversations")
        .select("id")
        .limit(1)
        .retry(false);
      throwIfDatabaseError(result, "checkDatabaseConnection");
    },
    { ...retry, operation: "checkDatabaseConnection" },
  );
}
