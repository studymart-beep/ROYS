import {
  createClient,
  type SupabaseClient,
  type WebSocketLikeConstructor,
} from "@supabase/supabase-js";
import WebSocket from "ws";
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

  return createClient(options.url, options.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    db: { timeout: timeoutMs },
    // supabase-js constructs its Realtime client eagerly even though ROYS only
    // uses PostgREST. Node 20 has no native WebSocket, so supply `ws` there.
    realtime: {
      transport: WebSocket as unknown as WebSocketLikeConstructor,
    },
    ...(options.fetchImpl ? { global: { fetch: options.fetchImpl } } : {}),
  });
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
