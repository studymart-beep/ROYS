/**
 * Structured error reporting for Gemini calls.
 *
 * Every failure is normalised into `GeminiError` with a stable `code`, so the
 * Telegram layer can answer the owner honestly and logs stay queryable.
 * Messages never contain the API key or prompt contents.
 */

export type GeminiErrorCode =
  | "rate_limited"
  | "timeout"
  | "network"
  | "server_error"
  | "unauthenticated"
  | "invalid_request"
  | "unknown";

export interface GeminiErrorOptions {
  code: GeminiErrorCode;
  status?: number;
  attempts?: number;
  cause?: unknown;
}

/** Codes worth retrying automatically. */
export const RETRYABLE_CODES: ReadonlySet<GeminiErrorCode> = new Set([
  "rate_limited",
  "timeout",
  "network",
  "server_error",
]);

export class GeminiError extends Error {
  readonly code: GeminiErrorCode;
  readonly status?: number;
  readonly attempts?: number;
  readonly retryable: boolean;

  constructor(message: string, options: GeminiErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : {});
    this.name = "GeminiError";
    this.code = options.code;
    if (options.status !== undefined) this.status = options.status;
    if (options.attempts !== undefined) this.attempts = options.attempts;
    this.retryable = RETRYABLE_CODES.has(options.code);
  }
}

/** Map an HTTP status from the Gemini API to an error code. */
export function codeForStatus(status: number): GeminiErrorCode {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "unauthenticated";
  if (status === 408) return "timeout";
  if (status >= 500) return "server_error";
  if (status >= 400) return "invalid_request";
  return "unknown";
}

/**
 * Normalise anything thrown by the SDK/network into a `GeminiError`.
 *
 * @param error - raw error
 * @param attempts - how many attempts were made before giving up
 */
export function toGeminiError(error: unknown, attempts = 1): GeminiError {
  if (error instanceof GeminiError) {
    return error;
  }

  // The SDK exposes HTTP failures as objects carrying an HTTP status.
  const status =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : undefined;

  const name = error instanceof Error ? error.name : "";
  const rawMessage = error instanceof Error ? error.message : "";
  const causeName =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.name
      : "";

  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    causeName === "TimeoutError"
  ) {
    return new GeminiError("Gemini request timed out", {
      code: "timeout",
      attempts,
      cause: error,
    });
  }

  // Google reports an invalid API key as HTTP 400 (INVALID_ARGUMENT) rather
  // than 401; classify by message so the owner is told the right fix.
  if (
    status !== undefined &&
    (status === 400 || status === 403) &&
    /api[ _-]?key/i.test(rawMessage)
  ) {
    return new GeminiError("Gemini rejected the API key", {
      code: "unauthenticated",
      status,
      attempts,
      cause: error,
    });
  }

  if (status !== undefined) {
    return new GeminiError(`Gemini API returned HTTP ${status}`, {
      code: codeForStatus(status),
      status,
      attempts,
      cause: error,
    });
  }

  if (error instanceof TypeError) {
    return new GeminiError("Gemini request failed at the network level", {
      code: "network",
      attempts,
      cause: error,
    });
  }

  const message = error instanceof Error ? error.message : String(error);
  return new GeminiError(`Unexpected Gemini error: ${message}`, {
    code: "unknown",
    attempts,
    cause: error,
  });
}
