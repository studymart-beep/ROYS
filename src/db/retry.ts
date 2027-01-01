import { DatabaseError, toDatabaseError } from "./errors.js";

/**
 * Bounded retry policy for database operations.
 *
 * Every database mutation in ROYS is idempotent (upserts, unique constraints,
 * deterministic event keys), so retrying on transient failures is safe.
 */
export interface RetryConfig {
  /** Total attempts including the first. Default 3. */
  attempts?: number;
  /** Base delay for exponential backoff. Default 250ms. */
  baseDelayMs?: number;
  /** Delay ceiling. Default 2000ms. */
  maxDelayMs?: number;
  /** Fraction (0..1) subtracted as jitter. Default 0.2. */
  jitter?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface RetryOptions extends RetryConfig {
  operation: string;
}

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 2000;
const DEFAULT_JITTER = 0.2;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertIntegerInRange(
  value: number,
  name: string,
  min: number,
  max?: number,
): void {
  if (
    !Number.isInteger(value) ||
    value < min ||
    (max !== undefined && value > max)
  ) {
    throw new Error(
      `${name} must be an integer ${max !== undefined ? `between ${min} and ${max}` : `>= ${min}`}`,
    );
  }
}

export async function withDatabaseRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const jitter = options.jitter ?? DEFAULT_JITTER;

  assertIntegerInRange(attempts, "attempts", 1);
  assertIntegerInRange(baseDelayMs, "baseDelayMs", 0);
  assertIntegerInRange(maxDelayMs, "maxDelayMs", 0);
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) {
    throw new Error("jitter must be between 0 and 1");
  }

  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const dbError =
        error instanceof DatabaseError
          ? new DatabaseError(error.code, {
              operation: error.operation || options.operation,
              ...(error.status !== undefined ? { status: error.status } : {}),
              attempts: attempt,
              cause: error.cause ?? error,
            })
          : toDatabaseError(error, options.operation, attempt);

      if (!dbError.retryable || attempt === attempts) {
        throw dbError;
      }

      const exponential = Math.min(
        maxDelayMs,
        baseDelayMs * 2 ** (attempt - 1),
      );
      const delayMs = Math.max(
        0,
        Math.round(exponential * (1 - jitter * random())),
      );
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  // Unreachable: the loop either returns or throws on the final attempt.
  throw new DatabaseError("unknown", {
    operation: options.operation,
    attempts,
  });
}
