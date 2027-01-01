/**
 * Structured error reporting for Supabase/PostgreSQL operations.
 *
 * Every failure is normalised into `DatabaseError` with a stable code and
 * the operation name. Messages are intentionally generic: PostgREST/Postgres
 * error details can include row values (including private messages) and must
 * never be logged or returned to Telegram.
 */

export type DatabaseErrorCode =
  | "connection"
  | "timeout"
  | "unavailable"
  | "rate_limited"
  | "conflict"
  | "invalid_input"
  | "unauthorised"
  | "not_found"
  | "schema"
  | "unknown";

/** Codes worth retrying automatically (all wrapped operations are idempotent). */
export const RETRYABLE_DATABASE_CODES: ReadonlySet<DatabaseErrorCode> = new Set(
  ["connection", "timeout", "unavailable", "rate_limited"],
);

export interface DatabaseErrorOptions {
  operation: string;
  status?: number;
  attempts?: number;
  cause?: unknown;
}

export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;
  readonly operation: string;
  readonly status?: number;
  readonly attempts: number;
  readonly retryable: boolean;

  constructor(code: DatabaseErrorCode, options: DatabaseErrorOptions) {
    super(
      `Database operation failed (${options.operation}): ${code}`,
      options.cause !== undefined ? { cause: options.cause } : {},
    );
    this.name = "DatabaseError";
    this.code = code;
    this.operation = options.operation;
    if (options.status !== undefined) this.status = options.status;
    this.attempts = options.attempts ?? 1;
    this.retryable = RETRYABLE_DATABASE_CODES.has(code);
  }
}

interface ErrorFields {
  code?: string;
  message?: string;
  hint?: string;
  name?: string;
  status?: number;
  cause?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function readFields(error: unknown): ErrorFields {
  const fields: ErrorFields = {};

  if (error instanceof Error) {
    fields.name = error.name;
    fields.message = error.message;
    if (error.cause !== undefined) fields.cause = error.cause;
  }

  const record = asRecord(error);
  if (!record) return fields;

  if (typeof record.code === "string") fields.code = record.code;
  if (typeof record.message === "string") fields.message = record.message;
  if (typeof record.hint === "string") fields.hint = record.hint;
  if (typeof record.name === "string") fields.name = record.name;
  if (typeof record.status === "number") fields.status = record.status;
  if (record.cause !== undefined) fields.cause = record.cause;

  return fields;
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

const TIMEOUT_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const RETRYABLE_SQL_STATES = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "55P03", // lock_not_available
  "53100", // disk_full
  "53200", // out_of_memory
  "53300", // too_many_connections
  "53400", // configuration_limit_exceeded
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

const SCHEMA_SQL_STATES = new Set([
  "42P01", // undefined_table
  "42703", // undefined_column
  "42883", // undefined_function
  "3F000", // invalid_schema_name
]);

function codeFromStatus(status: number): DatabaseErrorCode {
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "unavailable";
  if (status === 401 || status === 403) return "unauthorised";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status >= 400 && status <= 499) return "invalid_input";
  return "unknown";
}

function hasAbortShape(fields: ErrorFields): boolean {
  const message = fields.message ?? "";
  const hint = fields.hint ?? "";
  return (
    fields.name === "AbortError" ||
    fields.name === "TimeoutError" ||
    /request was aborted|aborted|timed? ?out/i.test(`${message} ${hint}`)
  );
}

function hasNetworkShape(fields: ErrorFields): boolean {
  const message = fields.message ?? "";
  if (fields.name === "TypeError" && /fetch failed|network/i.test(message)) {
    return true;
  }
  return /fetch failed|network error|failed to fetch/i.test(message);
}

function codeFromCause(cause: unknown): DatabaseErrorCode | undefined {
  if (cause === undefined) return undefined;
  const fields = readFields(cause);

  if (fields.code !== undefined) {
    if (TIMEOUT_CODES.has(fields.code)) return "timeout";
    if (NETWORK_CODES.has(fields.code)) return "connection";
  }
  if (
    fields.name === "TimeoutError" ||
    fields.name === "AbortError" ||
    hasAbortShape(fields)
  ) {
    return "timeout";
  }
  if (fields.name === "TypeError" || hasNetworkShape(fields)) {
    return "connection";
  }
  return undefined;
}

function classify(
  fields: ErrorFields,
  status: number | undefined,
): DatabaseErrorCode {
  const sqlCode = fields.code ?? "";

  // Explicit PostgreSQL/PostgREST error codes take precedence.
  if (sqlCode.startsWith("08")) return "connection";
  if (sqlCode === "57014") return "timeout";
  if (RETRYABLE_SQL_STATES.has(sqlCode)) return "unavailable";
  if (sqlCode === "23505") return "conflict";
  if (
    sqlCode === "23502" ||
    sqlCode === "23503" ||
    sqlCode === "23514" ||
    sqlCode.startsWith("22")
  ) {
    return "invalid_input";
  }
  if (sqlCode === "42501") return "unauthorised";
  if (SCHEMA_SQL_STATES.has(sqlCode)) return "schema";
  if (
    sqlCode === "PGRST205" ||
    sqlCode === "PGRST204" ||
    sqlCode === "PGRST202"
  ) {
    return "schema";
  }
  if (sqlCode === "PGRST116") return "not_found";
  if (sqlCode === "PGRST301" || sqlCode === "PGRST302") {
    return "unauthorised";
  }

  const effectiveStatus = status ?? fields.status;
  if (effectiveStatus !== undefined && effectiveStatus > 0) {
    return codeFromStatus(effectiveStatus);
  }

  if (hasAbortShape(fields)) return "timeout";
  const causeCode = codeFromCause(fields.cause);
  if (causeCode !== undefined) return causeCode;
  if (fields.name === "TypeError" || hasNetworkShape(fields)) {
    return "connection";
  }
  if (effectiveStatus === 0) return "connection";

  return "unknown";
}

/**
 * Normalise anything thrown by the Supabase client/fetch layer into a
 * `DatabaseError`. Raw error text is preserved only as `cause` and is never
 * part of the message.
 */
export function toDatabaseError(
  error: unknown,
  operation: string,
  attempts = 1,
  status?: number,
): DatabaseError {
  if (error instanceof DatabaseError) {
    return new DatabaseError(error.code, {
      operation: error.operation || operation,
      ...(error.status !== undefined
        ? { status: error.status }
        : status !== undefined
          ? { status }
          : {}),
      attempts,
      cause: error.cause ?? error,
    });
  }

  const fields = readFields(error);
  const effectiveStatus =
    status ?? (typeof fields.status === "number" ? fields.status : undefined);
  const code = classify(fields, effectiveStatus);

  return new DatabaseError(code, {
    operation,
    ...(effectiveStatus !== undefined ? { status: effectiveStatus } : {}),
    attempts,
    cause: error,
  });
}

/**
 * Convert a `{ error }` result from a Supabase/PostgREST call into a thrown
 * `DatabaseError`. Successful results are left untouched.
 */
export function throwIfDatabaseError(
  result: { error: unknown; status?: number },
  operation: string,
): void {
  if (result.error) {
    throw toDatabaseError(result.error, operation, 1, result.status);
  }
}
